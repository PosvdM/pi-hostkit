// checkPiRules（src/pirules.ts）拉起的子进程：在一个干净的 Node 进程里加载所装 pi 的私有模块，
// 用差分向量比对 pi 与 hostkit 的规则，然后退出。
// 用法：node pirules-child.js <pi 包目录> <pi 版本> <超时毫秒数>
//
// 结果的回传：父进程把一次性标记写进 stdin 后关闭 stdin。子进程在加载 pi 的模块之前读出标记，
// 比对完把 `<标记> <PiRulesCheck 的 JSON>` 一行写到文件描述符 PIRULES_RESULT_FD（一条单独的管道，
// 不用 stdout），父进程只认恰好一行、以本次标记开头的结果。pi 的模块写 stdout 不影响结果；
// 它们读不到已经消费掉的 stdin，也就无法冒充结果。
//
// 放在子进程里，是因为 pi 的模块在加载时会改动宿主进程的全局状态（例如经 Undici 替换全局 HTTP
// dispatcher），比对时 `applyAgentDirArg` 会写 `process.env`；而且 Node 按文件 URL 缓存模块，
// pi 在同一目录原地升级后，同一进程再加载拿到的仍是旧模块。

import { writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeWindowsShellPath, resolveReadToolPath, resolveToolPath } from "./paths.js";
import { parsePiArgs, type PiArgRules } from "./piargs.js";
import { PIRULES_RESULT_FD, type PiRulesCheck } from "./pirules.js";
import {
  PI_ARGS_FIELDS,
  READ_PATH_VECTORS,
  WINDOWS_SHELL_PATH_VECTORS,
  argsVectors,
  toolPathCwds,
  toolPathInputs,
} from "./pirules-vectors.js";

/** 比对用到的 pi 私有函数。 */
interface PiRuleModules {
  parseArgs: (args: string[]) => unknown;
  /** pi 1.7.0 起才有；更早的版本没有 `--agent-dir` 预解析。 */
  applyAgentDirArg?: (args: string[]) => unknown;
  resolveToCwd: (input: string, cwd: string) => unknown;
  resolveReadPathAsync: (input: string, cwd: string) => unknown;
  normalizeWindowsShellPath: (input: string) => unknown;
}

const MAX_DETAILS = 20;
/** 从这个版本起，pi 的 `main` 先用 `dist/cli/agent-dir-arg.js` 取走 `--agent-dir`。 */
const AGENT_DIR_SINCE = [1, 7, 0];

const ARGS_JS = "dist/cli/args.js";
const PATHS_JS = "dist/utils/paths.js";
const PATH_UTILS_JS = "dist/core/tools/path-utils.js";
const AGENT_DIR_JS = "dist/cli/agent-dir-arg.js";
const TOOLS_DIR = "dist/core/tools";

/**
 * pi 1.5.0 到 1.7.0 的 `dist/core/tools/` 下，各文件从 `./path-utils.js` 和 `../../utils/paths.js`
 * 导入的名字。文件类内置工具解析路径时实际调用的就是这些函数：`read` 用 `resolveReadPathAsync`，
 * 其余（`write`、`edit`、`find`、`grep`、`ls`）用 `resolveToCwd`；`pathExists` 只判断存在与否。
 * `path-utils.js` 本身和只用于显示的 `render-utils.js` 不在表内。比对的路径函数正是这几个，
 * 所以工具改用别的路径函数、或新增导入路径函数的工具时，比对结果就不能代表 pi 的行为。
 */
const TOOL_PATH_IMPORTS: Readonly<Record<string, string>> = {
  "edit-diff.js": "./path-utils.js: resolveToCwd",
  "edit.js": "./path-utils.js: resolveToCwd",
  "find.js": "./path-utils.js: pathExists, resolveToCwd",
  "grep.js": "./path-utils.js: resolveToCwd",
  "ls.js": "./path-utils.js: pathExists, resolveToCwd",
  "read.js": "./path-utils.js: resolveReadPathAsync",
  "write.js": "./path-utils.js: resolveToCwd",
};
const TOOL_PATH_IMPORTS_IGNORED = new Set(["path-utils.js", "render-utils.js"]);
const PATH_MODULES = ["./path-utils.js", "../../utils/paths.js"];

class Unverifiable extends Error {}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 版本号解析不了时按 1.7.0 起的规则处理，并要求有 `agent-dir-arg.js`。 */
function argRulesFor(version: string): PiArgRules {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return "1.7";
  const v = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== AGENT_DIR_SINCE[i]) return v[i]! > AGENT_DIR_SINCE[i]! ? "1.7" : "1.5";
  return "1.7";
}

async function load(packageDir: string, relative: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(path.join(packageDir, ...relative.split("/"))).href)) as Record<string, unknown>;
  } catch (error) {
    throw new Unverifiable(`无法加载 pi 的 ${relative}：${describe(error)}`);
  }
}

function requireFunction<T>(module: Record<string, unknown>, name: string, relative: string): T {
  const fn = module[name];
  if (typeof fn !== "function") throw new Unverifiable(`${relative} 没有导出函数 ${name}`);
  return fn as T;
}

/**
 * 从 pi 包目录加载比对用的私有函数。模块找不到、加载出错或导出不是函数时抛 `Unverifiable`。
 * 按 `"1.5"` 规则比对时（版本早于 1.7.0）不加载 `dist/cli/agent-dir-arg.js`。
 */
async function loadPiRuleModules(packageDir: string, rules: PiArgRules): Promise<PiRuleModules> {
  const [args, paths, tools] = [await load(packageDir, ARGS_JS), await load(packageDir, PATHS_JS), await load(packageDir, PATH_UTILS_JS)];
  const modules: PiRuleModules = {
    parseArgs: requireFunction(args, "parseArgs", ARGS_JS),
    resolveToCwd: requireFunction(tools, "resolveToCwd", PATH_UTILS_JS),
    resolveReadPathAsync: requireFunction(tools, "resolveReadPathAsync", PATH_UTILS_JS),
    normalizeWindowsShellPath: requireFunction(paths, "normalizeWindowsShellPath", PATHS_JS),
  };
  if (rules === "1.7") {
    modules.applyAgentDirArg = requireFunction(await load(packageDir, AGENT_DIR_JS), "applyAgentDirArg", AGENT_DIR_JS);
  }
  return modules;
}

/** 行首的具名导入语句 `import { a, b } from "<模块>"`，花括号内可以换行。 */
const NAMED_IMPORT = /^[ \t]*import\s*\{([^}]*)\}\s*from\s*(["'])([^"'\n]*)\2[ \t]*;?/gm;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
/** 文本中提到路径模块的地方。去掉能识别的具名导入后仍有这样的文本，就说明有别的引用写法。 */
const PATH_MODULE_MENTION = /path-utils|utils\/paths/;

/**
 * `source` 中从 `PATH_MODULES` 具名导入的名字，形如 `./path-utils.js: a, b`。
 * 只认行首、不带别名的具名导入。去掉这些语句后，文本中仍提到 `path-utils` 或 `utils/paths`
 * （命名空间导入、默认导入、带别名的导入、动态 `import()`、重导出、换了写法的模块路径，
 * 甚至注释）时抛 `Unverifiable`：这些写法引入的函数不在比对之列。
 */
function pathImports(file: string, source: string): string[] {
  const names = new Map<string, Set<string>>();
  const rest = source.replace(NAMED_IMPORT, (statement, list: string, _quote: string, from: string) => {
    if (!PATH_MODULES.includes(from)) return statement;
    const entries = list.split(",").map((n) => n.trim()).filter(Boolean);
    // 带别名或认不出的条目保留原文，由下面的检查报出。
    if (entries.length === 0 || !entries.every((n) => IDENTIFIER.test(n))) return statement;
    const set = names.get(from) ?? new Set<string>();
    for (const n of entries) set.add(n);
    names.set(from, set);
    return "";
  });
  if (PATH_MODULE_MENTION.test(rest)) {
    throw new Unverifiable(`${TOOLS_DIR}/${file} 以具名导入以外的写法引用了路径模块（命名空间、默认、别名、动态 import()、重导出等）`);
  }
  return PATH_MODULES.filter((from) => names.has(from)).map((from) => `${from}: ${[...names.get(from)!].sort().join(", ")}`);
}

/** 核对文件类内置工具实际调用的路径函数仍是 `TOOL_PATH_IMPORTS` 所列的，不一致时抛 `Unverifiable`。 */
async function checkToolPathImports(packageDir: string): Promise<void> {
  const dir = path.join(packageDir, ...TOOLS_DIR.split("/"));
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".js") && !TOOL_PATH_IMPORTS_IGNORED.has(f));
  } catch (error) {
    throw new Unverifiable(`无法列出 pi 的 ${TOOLS_DIR}：${describe(error)}`);
  }
  const actual: Record<string, string> = {};
  for (const file of files.sort()) {
    let source: string;
    try {
      source = await readFile(path.join(dir, file), "utf8");
    } catch (error) {
      throw new Unverifiable(`无法读取 pi 的 ${TOOLS_DIR}/${file}：${describe(error)}`);
    }
    const imports = pathImports(file, source);
    if (imports.length) actual[file] = imports.join("; ");
  }
  const problems: string[] = [];
  for (const file of new Set([...Object.keys(TOOL_PATH_IMPORTS), ...Object.keys(actual)])) {
    if (actual[file] !== TOOL_PATH_IMPORTS[file]) {
      problems.push(`${TOOLS_DIR}/${file} 导入的路径函数为 ${actual[file] ?? "（无）"}，hostkit 照搬的是 ${TOOL_PATH_IMPORTS[file] ?? "（无）"}`);
    }
  }
  if (problems.length) throw new Unverifiable(`文件类工具使用的路径函数变了：${problems.join("；")}`);
}

/** 运行 `fn`，再撤销它对 `process.env` 的修改（pi 的 `applyAgentDirArg` 会设置 `PI_CODING_AGENT_DIR`），免得影响后面的向量。 */
function withEnvRestored<T>(fn: () => T): T {
  const before = { ...process.env };
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    for (const [key, value] of Object.entries(before)) if (process.env[key] !== value) process.env[key] = value;
  }
}

type ParsedFields = { exited: boolean; errors: boolean; fileArgs: number; agentDir?: unknown; fields: Record<string, unknown> };

/** pi 的诊断只有 `{ type: "error" | "warning", message: string }` 两种；认不出的形状无法判断有没有错误。 */
function hasErrorDiagnostic(diagnostics: unknown[]): boolean {
  let error = false;
  for (const d of diagnostics) {
    const { type, message } = (d ?? {}) as { type?: unknown; message?: unknown };
    if (typeof d !== "object" || d === null || (type !== "error" && type !== "warning") || typeof message !== "string") {
      throw new Unverifiable(`parseArgs 的诊断形状不认识：${JSON.stringify(d) ?? String(d)}`);
    }
    if (type === "error") error = true;
  }
  return error;
}

/** pi 解析 `args` 的结果：`applyAgentDirArg`（如有）后接 `parseArgs`。形状不对时抛 `Unverifiable`。 */
function piParse(pi: PiRuleModules, args: string[]): ParsedFields {
  let rest = args;
  let agentDir: unknown;
  if (pi.applyAgentDirArg) {
    const taken = withEnvRestored(() => pi.applyAgentDirArg!([...args])) as { kind?: unknown; args?: unknown; agentDir?: unknown; message?: unknown } | null;
    if (taken?.kind === "error" && typeof taken.message === "string") return { exited: true, errors: true, fileArgs: 0, fields: {} };
    if (taken?.kind !== "ok" || !Array.isArray(taken.args) || !taken.args.every((a) => typeof a === "string")) {
      throw new Unverifiable("applyAgentDirArg 的返回值形状不认识");
    }
    rest = taken.args as string[];
    agentDir = taken.agentDir;
  }
  const parsed = pi.parseArgs([...rest]) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.diagnostics) || !Array.isArray(parsed.fileArgs)) {
    throw new Unverifiable("parseArgs 的返回值形状不认识");
  }
  const fields: Record<string, unknown> = {};
  for (const key of PI_ARGS_FIELDS) fields[key] = parsed[key];
  return { exited: false, errors: hasErrorDiagnostic(parsed.diagnostics), fileArgs: parsed.fileArgs.length, agentDir, fields };
}

type Outcome = { value?: unknown; error?: string };

/** 调用一侧的函数，把抛错也当作一种结果，便于两侧比较。 */
async function outcome(fn: () => unknown): Promise<Outcome> {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: describe(error) };
  }
}

function show(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function compareOutcome(label: string, mine: Outcome, theirs: Outcome, out: string[]): void {
  if (mine.error !== undefined || theirs.error !== undefined) {
    if ((mine.error === undefined) !== (theirs.error === undefined)) {
      out.push(`${label}：hostkit ${mine.error !== undefined ? `抛错（${mine.error}）` : show(mine.value)}，pi ${theirs.error !== undefined ? `抛错（${theirs.error}）` : show(theirs.value)}`);
    }
    return;
  }
  if (mine.value !== theirs.value) out.push(`${label}：hostkit ${show(mine.value)}，pi ${show(theirs.value)}`);
}

function compareArgs(pi: PiRuleModules, rules: PiArgRules, sessionFile: string, out: string[]): void {
  for (const args of argsVectors(sessionFile)) {
    const label = `参数 ${JSON.stringify(args)}`;
    const mine = parsePiArgs(args, rules);
    let theirs: ParsedFields;
    try {
      theirs = piParse(pi, args);
    } catch (error) {
      if (error instanceof Unverifiable) throw error;
      out.push(`${label}：pi 解析时抛错（${describe(error)}）`);
      continue;
    }
    if ((mine.errors.length > 0) !== theirs.errors) {
      out.push(`${label}：hostkit ${mine.errors.length ? "判为出错" : "判为没有错误"}，pi ${theirs.errors ? "判为出错" : "判为没有错误"}`);
    }
    if (theirs.exited) continue;
    for (const key of PI_ARGS_FIELDS) {
      if (mine[key] !== theirs.fields[key]) out.push(`${label}：${key} 在 hostkit 为 ${show(mine[key])}，pi 为 ${show(theirs.fields[key])}`);
    }
    if (mine.fileArgs !== theirs.fileArgs) out.push(`${label}：@file 参数 hostkit ${mine.fileArgs} 个，pi ${theirs.fileArgs} 个`);
    if (rules === "1.7" && mine.agentDir !== theirs.agentDir) {
      out.push(`${label}：agentDir 在 hostkit 为 ${show(mine.agentDir)}，pi 为 ${show(theirs.agentDir)}`);
    }
  }
}

async function comparePaths(pi: PiRuleModules, root: string, out: string[]): Promise<void> {
  for (const cwd of toolPathCwds(root)) {
    for (const input of toolPathInputs(root)) {
      compareOutcome(
        `工具路径 ${JSON.stringify(input)}（cwd ${cwd}）`,
        await outcome(() => resolveToolPath(input, cwd)),
        await outcome(() => pi.resolveToCwd(input, cwd)),
        out,
      );
    }
  }
  const dir = path.join(root, "read");
  await mkdir(dir, { recursive: true });
  for (const name of READ_PATH_VECTORS.files) await writeFile(path.join(dir, name), "x");
  for (const input of READ_PATH_VECTORS.inputs) {
    compareOutcome(
      `读文件路径 ${JSON.stringify(input)}`,
      await outcome(() => resolveReadToolPath(input, dir)),
      await outcome(() => pi.resolveReadPathAsync(input, dir)),
      out,
    );
  }
  for (const input of WINDOWS_SHELL_PATH_VECTORS) {
    compareOutcome(
      `Windows shell 路径 ${JSON.stringify(input)}`,
      await outcome(() => normalizeWindowsShellPath(input)),
      await outcome(() => pi.normalizeWindowsShellPath(input)),
      out,
    );
  }
}

/** 在本进程内比对 `packageDir` 处的 pi（版本为 `version`）。不会 reject。 */
async function runCheck(packageDir: string, version: string): Promise<PiRulesCheck> {
  const rules = argRulesFor(version);
  let pi: PiRuleModules;
  try {
    pi = await loadPiRuleModules(packageDir, rules);
    await checkToolPathImports(packageDir);
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [describe(error)] };
  }
  let root: string;
  try {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "hostkit-pirules-")));
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [`无法创建比对用的临时目录：${describe(error)}`] };
  }
  try {
    const out: string[] = [];
    compareArgs(pi, rules, path.join(root, "s", "a.jsonl"), out);
    await comparePaths(pi, root, out);
    if (out.length === 0) return { ok: true };
    const details = out.slice(0, MAX_DETAILS);
    if (out.length > MAX_DETAILS) details.push(`另有 ${out.length - MAX_DETAILS} 处不一致`);
    return { ok: false, reason: "mismatch", details };
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [describe(error)] };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/** 读完 stdin（父进程写入的一次性标记）。必须在加载 pi 的模块之前完成。 */
async function readNonce(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

const nonce = await readNonce();
const [packageDir, version, timeout] = process.argv.slice(2);
const timeoutMs = Number(timeout);
if (!nonce || packageDir === undefined || version === undefined || !(timeoutMs > 0)) {
  console.error("用法：pirules-child.js <pi 包目录> <pi 版本> <超时毫秒数>，stdin 为一次性标记");
  process.exit(2);
}
// 父进程被强制结束后不会再来终止本进程：比对卡在异步操作上时自己退出。卡在同步死循环里时
// 这个定时器不会触发，见 docs/design.md 的“pi 版本”。
setTimeout(() => process.exit(3), timeoutMs).unref();
const result = await runCheck(packageDir, version).catch((error): PiRulesCheck => ({ ok: false, reason: "unverifiable", details: [describe(error)] }));
writeSync(PIRULES_RESULT_FD, `${nonce} ${JSON.stringify(result)}\n`);
// pi 的模块可能留下定时器或句柄，写完结果就退出，不等事件循环清空。
process.exit(0);
