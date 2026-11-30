// 比对子进程（src/pirules-child.ts）用：找出 pi 的文件类内置工具从路径模块导入了哪些函数。
//
// 用 acorn 把每个工具文件解析成语法树，取出全部模块引用：静态导入、重导出、动态 import()、
// require 以及 createRequire 得到的 require。每个模块说明符都按 Node 的规则解析成文件
// （ESM 用带 parent 参数的 import.meta.resolve，要求子进程以 --experimental-import-meta-resolve
// 启动；CommonJS 用 createRequire(...).resolve），再与路径模块按真实路径和文件标识比较，
// 不比较说明符的字符串。

import { parse } from "acorn";
import { realpathSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 无法核对：比对子进程把它转成 `unverifiable`。 */
export class Unverifiable extends Error {}

/** 要找的路径模块：`label` 用于结果和说明，`file` 是它的绝对路径。 */
export interface PathModule {
  label: string;
  file: string;
}

/** 语法树节点。只读取下面用到的字段，其余字段按需取。 */
interface AstNode {
  type: string;
  start: number;
  [key: string]: unknown;
}

/** 一处模块引用。`names` 为 undefined 表示不是能完整识别的具名导入。 */
interface Reference {
  specifier: string;
  kind: "import" | "require";
  names?: string[];
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string" && typeof (value as AstNode).start === "number";
}

/** 按先序遍历语法树，`visit` 拿到每个节点和它的父节点。用显式栈，不受递归深度限制。 */
function walk(root: AstNode, visit: (node: AstNode, parent: AstNode | undefined) => void): void {
  const stack: [AstNode, AstNode | undefined][] = [[root, undefined]];
  while (stack.length) {
    const [node, parent] = stack.pop()!;
    visit(node, parent);
    const children: AstNode[] = [];
    for (const [key, value] of Object.entries(node)) {
      if (key === "type") continue;
      if (Array.isArray(value)) children.push(...value.filter(isNode));
      else if (isNode(value)) children.push(value);
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i]!, node]);
  }
}

/** 字符串字面量或不含插值的模板字符串的值，其他表达式返回 undefined。 */
function staticString(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && (node.expressions as unknown[]).length === 0) {
    const cooked = (node.quasis as { value: { cooked?: unknown } }[])[0]?.value.cooked;
    return typeof cooked === "string" ? cooked : undefined;
  }
  return undefined;
}

function identifierName(node: unknown): string | undefined {
  return isNode(node) && node.type === "Identifier" ? (node.name as string) : undefined;
}

/** `createRequire` 或 `<对象>.createRequire`（含 `["createRequire"]`）。 */
function isCreateRequireRef(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return node.name === "createRequire";
  if (node.type !== "MemberExpression") return false;
  return node.computed ? staticString(node.property) === "createRequire" : identifierName(node.property) === "createRequire";
}

function isCreateRequireCall(node: unknown): node is AstNode {
  return isNode(node) && node.type === "CallExpression" && isCreateRequireRef(node.callee);
}

/** 标识符 `node` 在父节点 `parent` 中是不是对某个变量的引用（属性名、标签、导入说明里的名字不算）。 */
function isReference(node: AstNode, parent: AstNode | undefined): boolean {
  if (!parent) return true;
  switch (parent.type) {
    case "MemberExpression":
      return parent.property !== node || parent.computed === true;
    case "Property":
      return parent.key !== node || parent.computed === true || parent.shorthand === true;
    case "MethodDefinition":
    case "PropertyDefinition":
      return parent.key !== node || parent.computed === true;
    case "ImportSpecifier":
    case "ImportDefaultSpecifier":
    case "ImportNamespaceSpecifier":
    case "LabeledStatement":
    case "BreakStatement":
    case "ContinueStatement":
    case "MetaProperty":
      return false;
    default:
      return true;
  }
}

/**
 * `source` 中的全部模块引用。语法错误、动态 `import()` 的参数不是字符串字面量、`require` 或
 * `createRequire` 的用法无法静态确定时抛 `Unverifiable`。`.cjs` 按脚本解析，其余按 ES 模块。
 */
export function moduleReferences(file: string, source: string): Reference[] {
  let ast: AstNode;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: file.endsWith(".cjs") ? "script" : "module", allowHashBang: true }) as unknown as AstNode;
  } catch (error) {
    throw new Unverifiable(`无法解析 ${file}：${describe(error)}`);
  }
  const fail = (node: AstNode, what: string) => {
    throw new Unverifiable(`${file} 第 ${source.slice(0, node.start).split("\n").length} 行${what}，无法确定引用的模块`);
  };

  // 先找出 `const <名字> = createRequire(...)`：这些名字和 `require` 一样当作 require 函数。
  // 先扫一遍，是因为函数里可能在声明语句之前就用到它们。
  const requireNames = new Set(["require"]);
  walk(ast, (node) => {
    if (node.type === "VariableDeclarator" && isCreateRequireCall(node.init)) {
      const name = identifierName(node.id);
      if (name) requireNames.add(name);
    }
  });

  const refs: Reference[] = [];
  /** 合法的 createRequire 引用：它所在的调用的结果赋给了 require 名字，或者被直接调用。 */
  const allowedCreateRequire = new Set<AstNode>();
  const isRequireCallee = (callee: unknown) => {
    const name = identifierName(callee);
    return (name !== undefined && requireNames.has(name)) || isCreateRequireCall(callee);
  };
  walk(ast, (node, parent) => {
    switch (node.type) {
      case "ImportDeclaration": {
        const specifiers = node.specifiers as AstNode[];
        const named = specifiers.length > 0 && specifiers.every((s) => s.type === "ImportSpecifier" && identifierName(s.imported) !== undefined && identifierName(s.imported) === identifierName(s.local));
        refs.push({ specifier: staticString(node.source)!, kind: "import", names: named ? specifiers.map((s) => identifierName(s.imported)!) : undefined });
        return;
      }
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
        if (node.source) refs.push({ specifier: staticString(node.source)!, kind: "import" });
        return;
      case "ImportExpression": {
        const specifier = staticString(node.source);
        if (specifier === undefined) fail(node, "的动态 import() 参数不是字符串字面量");
        refs.push({ specifier: specifier!, kind: "import" });
        return;
      }
      case "CallExpression": {
        if (isCreateRequireCall(node)) {
          const declared = parent?.type === "VariableDeclarator" && parent.init === node && identifierName(parent.id) !== undefined;
          const called = parent?.type === "CallExpression" && parent.callee === node;
          if (!declared && !called) fail(node, "的 createRequire 结果没有赋给变量或直接调用");
          allowedCreateRequire.add(node.callee as AstNode);
        }
        if (isRequireCallee(node.callee)) {
          const args = node.arguments as AstNode[];
          const specifier = args.length === 1 ? staticString(args[0]) : undefined;
          if (specifier === undefined) fail(node, "的 require 参数不是一个字符串字面量");
          refs.push({ specifier: specifier!, kind: "require" });
        }
        return;
      }
      case "MemberExpression":
        if (isCreateRequireRef(node) && !allowedCreateRequire.has(node)) fail(node, "以无法确定的方式使用了 createRequire");
        return;
      case "Identifier": {
        if (!isReference(node, parent)) return;
        const name = node.name as string;
        if (name === "createRequire" && !allowedCreateRequire.has(node)) fail(node, "以无法确定的方式使用了 createRequire");
        if (requireNames.has(name)) {
          const callee = parent?.type === "CallExpression" && parent.callee === node;
          const declared = parent?.type === "VariableDeclarator" && parent.id === node && isCreateRequireCall(parent.init);
          if (!callee && !declared) fail(node, `以无法确定的方式使用了 ${name}`);
        }
        return;
      }
    }
  });
  return refs;
}

/** 文件的真实路径和文件标识（`dev:ino`；文件系统不提供 inode 号时为 undefined）。 */
interface FileIdentity {
  real: string;
  id?: string;
}

async function identify(file: string): Promise<FileIdentity> {
  const real = realpathSync.native(file);
  const s = await stat(real, { bigint: true });
  return { real, id: s.ino === 0n ? undefined : `${s.dev}:${s.ino}` };
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.real === b.real || (a.id !== undefined && a.id === b.id);
}

/**
 * 确认 `import.meta.resolve` 认 parent 参数。没有 --experimental-import-meta-resolve 时 Node 忽略它，
 * 按本文件的位置解析，结果就不是 pi 的模块实际引用的文件。
 */
function assertResolveWithParent(): void {
  // 不认 parent 时结果是本文件旁边的 c.js，而不是 hostkit-probe/ 下的。两个文件都不必存在。
  const parent = new URL("./hostkit-probe/b.js", import.meta.url).href;
  let resolved: string | undefined;
  try {
    resolved = import.meta.resolve("./c.js", parent);
  } catch {}
  if (resolved !== new URL("./hostkit-probe/c.js", import.meta.url).href) {
    throw new Unverifiable("Node 的 import.meta.resolve 不支持 parent 参数（比对子进程需要 --experimental-import-meta-resolve）");
  }
}

/** 按 Node 的规则解析 `ref`，返回文件路径；Node 内置模块返回 undefined。解析不了时抛 `Unverifiable`。 */
function resolveReference(ref: Reference, file: string, label: string): string | undefined {
  try {
    if (ref.kind === "require") {
      const resolved = createRequire(file).resolve(ref.specifier);
      return isBuiltin(resolved) ? undefined : resolved;
    }
    const url = new URL(import.meta.resolve(ref.specifier, pathToFileURL(file).href));
    if (url.protocol === "node:") return undefined;
    if (url.protocol !== "file:") throw new Error(`解析结果 ${url.href} 不是文件`);
    return fileURLToPath(url);
  } catch (error) {
    throw new Unverifiable(`无法解析 ${label} 引用的 ${JSON.stringify(ref.specifier)}：${describe(error)}`);
  }
}

/**
 * `dir` 下一层文件（`.js`、`.mjs`、`.cjs`，`ignored` 中的除外）从 `modules` 具名导入的名字，
 * 形如 `{ "read.js": "./path-utils.js: resolveReadPathAsync" }`；没有从路径模块导入的文件不出现。
 * 以具名导入以外的方式（默认、命名空间、别名、只为副作用的导入、重导出、动态 import()、require）
 * 引用路径模块，或任何一处引用解析不了、文件读不了或解析不了时，抛 `Unverifiable`。
 * `displayDir` 只用于说明。
 */
export async function pathModuleImports(
  dir: string,
  displayDir: string,
  modules: readonly PathModule[],
  ignored: ReadonlySet<string>,
): Promise<Record<string, string>> {
  assertResolveWithParent();
  const targets: { label: string; identity: FileIdentity }[] = [];
  for (const m of modules) {
    try {
      targets.push({ label: m.label, identity: await identify(m.file) });
    } catch (error) {
      throw new Unverifiable(`无法读取路径模块 ${m.label}：${describe(error)}`);
    }
  }
  let files: string[];
  try {
    files = (await readdir(dir, { withFileTypes: true }))
      .filter((e) => /\.[cm]?js$/.test(e.name) && !ignored.has(e.name))
      .map((e) => e.name)
      .sort();
  } catch (error) {
    throw new Unverifiable(`无法列出 ${displayDir}：${describe(error)}`);
  }
  const identities = new Map<string, FileIdentity>();
  const result: Record<string, string> = {};
  for (const name of files) {
    const file = path.join(dir, name);
    const label = `${displayDir}/${name}`;
    let source: string;
    try {
      source = await readFile(file, "utf8");
    } catch (error) {
      throw new Unverifiable(`无法读取 ${label}：${describe(error)}`);
    }
    const imported = new Map<string, Set<string>>();
    for (const ref of moduleReferences(label, source)) {
      const resolved = resolveReference(ref, file, label);
      if (resolved === undefined) continue;
      let identity = identities.get(resolved);
      if (!identity) {
        try {
          identity = await identify(resolved);
        } catch (error) {
          throw new Unverifiable(`${label} 引用的 ${JSON.stringify(ref.specifier)} 解析为 ${resolved}，无法读取：${describe(error)}`);
        }
        identities.set(resolved, identity);
      }
      const target = targets.find((t) => sameFile(t.identity, identity!));
      if (!target) continue;
      if (!ref.names) {
        throw new Unverifiable(`${label} 以具名导入以外的方式引用了路径模块 ${target.label}（${JSON.stringify(ref.specifier)}，${ref.kind === "require" ? "require" : "默认、命名空间、别名、副作用导入、重导出或动态 import()"}）`);
      }
      const set = imported.get(target.label) ?? new Set<string>();
      for (const n of ref.names) set.add(n);
      imported.set(target.label, set);
    }
    const entries = modules.filter((m) => imported.has(m.label)).map((m) => `${m.label}: ${[...imported.get(m.label)!].sort().join(", ")}`);
    if (entries.length) result[name] = entries.join("; ");
  }
  return result;
}
