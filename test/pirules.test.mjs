import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { checkPiRules, PI_PACKAGE_NAME } from "../dist/index.js";
import { spawn } from "node:child_process";
import { parseChildResult, PIRULES_CHILD_EXEC_ARGV, runPiRulesChild } from "../dist/pirules.js";
import { piInstall, tempDir } from "./helpers.mjs";

const MODULES = {
  args: "dist/cli/args.js",
  paths: "dist/utils/paths.js",
  tools: "dist/core/tools/path-utils.js",
  agentDir: "dist/cli/agent-dir-arg.js",
};

/** pi 1.5.0 到 1.7.0 的文件类内置工具从 path-utils.js 导入的名字（src/pirules-child.ts 的 TOOL_PATH_IMPORTS）。 */
const TOOL_IMPORTS = {
  "edit-diff.js": ["resolveToCwd"],
  "edit.js": ["resolveToCwd"],
  "find.js": ["pathExists", "resolveToCwd"],
  "grep.js": ["resolveToCwd"],
  "ls.js": ["pathExists", "resolveToCwd"],
  "read.js": ["resolveReadPathAsync"],
  "write.js": ["resolveToCwd"],
};

let root;
let cleanup;
let real;
before(async () => {
  ({ dir: root, cleanup } = await tempDir("hostkit-pirules-test-"));
  real = await piInstall();
});
after(() => cleanup());

const realUrl = (relative) => pathToFileURL(path.join(real.packageDir, ...relative.split("/"))).href;
const reexport = (key) => `export * from ${JSON.stringify(realUrl(MODULES[key]))};\n`;

function toolSources(imports = TOOL_IMPORTS) {
  return Object.fromEntries(Object.entries(imports).map(([file, names]) => [file, `import { ${names.join(", ")} } from "./path-utils.js";\n`]));
}

/**
 * 假的 pi 包：`modules` 的键是 MODULES 里的名字，值为 "real" 时转导出所装 pi 的同名模块，
 * 为字符串时作为模块源码，没有列出的模块不创建。`tools` 是 dist/core/tools/ 下其他文件的源码，
 * 默认只含 TOOL_IMPORTS 的导入语句（比对只解析这些文件和它们引用的模块，不加载它们）。
 */
async function fakePi(name, version, modules, tools = toolSources()) {
  const packageDir = path.join(root, name);
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: PI_PACKAGE_NAME, version, type: "module", bin: { pi: "cli.js" } }));
  await writeFile(path.join(packageDir, "cli.js"), "");
  for (const [key, source] of Object.entries(modules)) {
    const file = path.join(packageDir, ...MODULES[key].split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source === "real" ? reexport(key) : source);
  }
  const toolsDir = path.join(packageDir, "dist", "core", "tools");
  await mkdir(toolsDir, { recursive: true });
  for (const [file, source] of Object.entries(tools)) await writeFile(path.join(toolsDir, file), source);
  return { packageDir, cliEntry: path.join(packageDir, "cli.js"), version, supported: true };
}

const realAgentDir = () => (real.version.startsWith("1.5.") || real.version.startsWith("1.6.") ? undefined : "real");
/** 与所装 pi 同一类的版本号：所装 pi 有 --agent-dir 预解析时为 1.7.0，否则为 1.6.9。 */
const fakeVersion = () => (realAgentDir() ? "1.7.0" : "1.6.9");
const allReal = () => ({ args: "real", paths: "real", tools: "real", ...(realAgentDir() ? { agentDir: "real" } : {}) });
const otherResolveToCwd = () => `${reexport("tools")}export function resolveToCwd() { return "/elsewhere"; }\n`;

describe("checkPiRules", () => {
  test("the installed pi matches hostkit's rules; its modules are not loaded into this process", async () => {
    const env = JSON.stringify(process.env);
    // pi 1.7.0 的参数模块加载时经 Undici 替换全局 HTTP dispatcher。
    const dispatcher = Symbol.for("undici.globalDispatcher.1");
    const before = globalThis[dispatcher];
    const result = await checkPiRules(real);
    assert.deepEqual(result, { ok: true });
    assert.equal(JSON.stringify(process.env), env);
    assert.equal(globalThis[dispatcher], before);
  });

  test("the installed pi's file tools import the path functions hostkit copies", async () => {
    const dir = path.join(real.packageDir, "dist", "core", "tools");
    for (const [file, names] of Object.entries(TOOL_IMPORTS)) {
      const source = await readFile(path.join(dir, file), "utf8");
      assert.ok(source.includes(`import { ${names.join(", ")} } from "./path-utils.js"`), file);
    }
  });

  test("results are cached per package directory and version", async () => {
    const first = checkPiRules(real);
    assert.equal(checkPiRules({ ...real }), first);
    assert.notEqual(checkPiRules({ ...real, version: `${real.version}-other` }), first);
  });

  test("a pi upgraded in place in the same directory is checked with its new modules", async () => {
    const pi = await fakePi("in-place", fakeVersion(), allReal());
    assert.deepEqual(await checkPiRules(pi), { ok: true });
    await writeFile(path.join(pi.packageDir, ...MODULES.tools.split("/")), otherResolveToCwd());
    const result = await checkPiRules({ ...pi, version: fakeVersion().replace(/\d+$/, "99") });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "mismatch");
  });

  test("pi 1.7.0 and later must have the --agent-dir pre-parse module", async () => {
    const { agentDir, ...rest } = allReal();
    const result = await checkPiRules(await fakePi("no-agent-dir-1.7", "1.7.0", rest));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unverifiable");
    assert.match(result.details.join("\n"), /agent-dir-arg\.js/);
    const unparseable = await checkPiRules(await fakePi("no-agent-dir-x", "next", rest));
    assert.equal(unparseable.reason, "unverifiable");
  });

  test("before 1.7.0 the module is not needed and --agent-dir is compared as an unknown option", async () => {
    const { agentDir, ...rest } = allReal();
    assert.deepEqual(await checkPiRules(await fakePi("no-agent-dir-1.6", "1.6.9", rest)), { ok: true });
    if (!realAgentDir()) return;
    // 版本号早于 1.7.0、实际却先取走 --agent-dir 的 pi：按没有预解析的规则比对，结果不一致。
    const args = `import { applyAgentDirArg } from ${JSON.stringify(realUrl(MODULES.agentDir))};
import { parseArgs as real } from ${JSON.stringify(realUrl(MODULES.args))};
export function parseArgs(args) { const r = applyAgentDirArg(args); return real(r.kind === "ok" ? r.args : args); }
`;
    const result = await checkPiRules(await fakePi("pre-parse-1.6", "1.6.9", { ...rest, args }));
    assert.equal(result.reason, "mismatch");
    assert.match(result.details.join("\n"), /--agent-dir/);
  });

  test("a pi that does not pre-parse --agent-dir is a mismatch", async () => {
    const noop = "export function applyAgentDirArg(args) { return { kind: \"ok\", args: [...args], agentDir: undefined }; }\n";
    const result = await checkPiRules(await fakePi("noop-agent-dir", "1.7.0", { ...allReal(), agentDir: noop }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "mismatch");
    assert.match(result.details.join("\n"), /--agent-dir/);
  });

  test("missing modules, missing exports and unknown result shapes are unverifiable", async () => {
    const { args, ...noArgs } = allReal();
    const mappedDiagnostics = `import { parseArgs as real } from ${JSON.stringify(realUrl(MODULES.args))};
export function parseArgs(args) {
  const r = real(args);
  return { ...r, diagnostics: r.diagnostics.map((d) => ({ level: d.type, text: d.message })) };
}
`;
    const cases = {
      "missing-args": noArgs,
      "missing-export": { ...allReal(), tools: `export { resolveToCwd, resolveReadPath } from ${JSON.stringify(realUrl(MODULES.tools))};\n` },
      "throws-on-load": { ...allReal(), paths: "throw new Error(\"boom\");\n" },
      "shape": { ...allReal(), args: "export function parseArgs() { return {}; }\n" },
      "diagnostic-shape": { ...allReal(), args: mappedDiagnostics },
    };
    for (const [name, modules] of Object.entries(cases)) {
      const result = await checkPiRules(await fakePi(name, fakeVersion(), modules));
      assert.equal(result.ok, false, name);
      assert.equal(result.reason, "unverifiable", name);
      assert.ok(result.details.length > 0, name);
      if (name === "missing-args") assert.match(result.details[0], /args.js/);
      if (name === "missing-export") assert.match(result.details[0], /resolveReadPathAsync/);
      if (name === "diagnostic-shape") assert.match(result.details[0], /诊断/);
    }
  });

  test("a file tool that uses another path function, or a new tool importing one, is unverifiable", async () => {
    const cases = {
      "read-sync": toolSources({ ...TOOL_IMPORTS, "read.js": ["resolveReadPath"] }),
      "new-tool": { ...toolSources(), "move.js": 'import { expandPath } from "./path-utils.js";\n' },
      "new-cjs-tool": { ...toolSources(), "move.cjs": 'const { expandPath } = require("./path-utils.js");\n' },
      "direct-resolve": { ...toolSources(), "write.js": 'import { resolvePath } from "../../utils/paths.js";\n' },
      "namespace-import": { ...toolSources(), "grep.js": 'import * as p from "./path-utils.js";\n' },
      "missing-tool": Object.fromEntries(Object.entries(toolSources()).filter(([file]) => file !== "edit.js")),
    };
    for (const [name, tools] of Object.entries(cases)) {
      const result = await checkPiRules(await fakePi(`tools-${name}`, fakeVersion(), allReal(), tools));
      assert.equal(result.ok, false, name);
      assert.equal(result.reason, "unverifiable", name);
      assert.match(result.details[0], /core\/tools/, name);
    }
  });

  /**
   * 从 `dist/core/tools/` 下引用路径模块的各种写法：[path-utils.js, utils/paths.js]。都按 Node 的规则解析到
   * 名为 `name` 的假 pi 包里的路径模块（绝对路径和 file: URL 只对这个包成立）。
   */
  function spellings(name) {
    const packageDir = path.join(root, name);
    const pathUtils = path.join(packageDir, "dist", "core", "tools", "path-utils.js");
    const paths = path.join(packageDir, "dist", "utils", "paths.js");
    return {
      "dot-segment": ["./../tools/./path-utils.js", "../../utils/./paths.js"],
      "dot-dot": ["../tools/path-utils.js", "../../core/../utils/paths.js"],
      "percent-encoded": ["./path%2Dutils.js", "../../utils/path%73.js"],
      "query-and-hash": ["./path-utils.js?v=1", "../../utils/paths.js#x"],
      "absolute": [pathToFileURL(pathUtils).pathname, pathToFileURL(paths).pathname],
      "file-url": [pathToFileURL(pathUtils).href, pathToFileURL(paths).href],
      "case": ["./PATH-UTILS.js", "../../Utils/Paths.js"],
    };
  }
  /** 文件系统是否不区分大小写（Windows 和 macOS 的默认卷）。 */
  const caseInsensitive = (pi) => existsSync(path.join(pi.packageDir, "DIST", "CORE", "TOOLS", "PATH-UTILS.JS"));
  const withRead = (code) => ({ ...toolSources(), "read.js": `${toolSources()["read.js"]}${code}\n` });

  test("tool imports are resolved by Node's rules, so other spellings of the path modules are recognized", async () => {
    const probe = await fakePi("spelling-probe", fakeVersion(), allReal());
    for (const name of Object.keys(spellings("spelling-probe"))) {
      // 只换写法、仍是同样的具名导入：结果为 ok。
      const read = `import { resolveReadPathAsync } from ${JSON.stringify(spellings(`spelling-${name}`)[name][0])};\n`;
      const [pathUtils, paths] = spellings(`spelling-${name}-new`)[name];
      const move = `import { resolveToCwd } from ${JSON.stringify(pathUtils)};\nimport { normalizeWindowsShellPath } from ${JSON.stringify(paths)};\n`;
      const same = await checkPiRules(await fakePi(`spelling-${name}`, fakeVersion(), allReal(), { ...toolSources(), "read.js": read }));
      // 新增的 move.js 不在 TOOL_PATH_IMPORTS 中：两处导入都被认出时，报的正是这两个函数。
      const added = await checkPiRules(await fakePi(`spelling-${name}-new`, fakeVersion(), allReal(), { ...toolSources(), "move.js": move }));
      if (name === "case" && !caseInsensitive(probe)) {
        // 大小写敏感的文件系统上，这个写法指向不存在的文件。
        for (const result of [same, added]) {
          assert.equal(result.reason, "unverifiable", name);
          assert.match(result.details[0], /无法读取/, name);
        }
        continue;
      }
      assert.deepEqual(same, { ok: true }, name);
      assert.equal(added.reason, "unverifiable", name);
      assert.match(added.details[0], /move\.js 导入的路径函数为 \.\/path-utils\.js: resolveToCwd; \.\.\/\.\.\/utils\/paths\.js: normalizeWindowsShellPath，/, name);
    }
  });

  test("other ways of reaching a path module, unresolvable references and unparsable files are unverifiable", async () => {
    await fakePi("reach-probe", fakeVersion(), allReal());
    // 保留 read.js 原来的具名导入，另用别的写法引入路径模块。
    const extra = {
      // 第 2 轮审查的例子：具名导入之外另有命名空间导入。
      "namespace": 'import * as p from "./path-utils.js";',
      // 第 3 轮审查的例子：Node 解析到同一文件、字符串却不同的路径。
      "dot-segment": 'import { resolvePath } from "../../utils/./paths.js";',
      "dot-dot": 'import { resolveReadPath } from "../tools/path-utils.js";',
      "case": 'import { resolveReadPath } from "./PATH-UTILS.js";',
      "absolute": `import { resolveReadPath } from ${JSON.stringify(spellings("reach-absolute").absolute[0])};`,
      "file-url": `import { resolveReadPath } from ${JSON.stringify(spellings("reach-file-url")["file-url"][0])};`,
      // 另一个包里的同名模块不是路径模块（见下一个用例），这里另有一处真正的路径模块引用。
      "other-package-plus-namespace": `import { resolveReadPath } from ${JSON.stringify(spellings("reach-probe")["file-url"][0])};\nimport * as p from "./path-utils.js";`,
      "default": 'import p from "../../utils/paths.js";',
      "default-and-named": 'import p, { resolveReadPath } from "./path-utils.js";',
      "alias": 'import { resolveReadPath as resolveToCwd2 } from "./path-utils.js";',
      "string-name": 'import { "resolveReadPath" as resolveReadPath } from "./path-utils.js";',
      "side-effect": 'import "../../utils/paths.js";',
      "no-extension": 'import { resolveReadPath } from "./path-utils";',
      "reexport": 'export { resolveReadPath } from "./path-utils.js";',
      "reexport-all": 'export * from "../../utils/paths.js";',
      "reexport-namespace": 'export * as p from "./path-utils.js";',
      "dynamic": 'const p = await import("./path-utils.js");',
      "dynamic-template": "const p = await import(`../../utils/paths.js`);",
      "dynamic-expression": 'const p = await import("./path-" + "utils.js");',
      "dynamic-variable": 'const name = "./path-utils.js";\nconst p = await import(name);',
      "data-url": 'import "data:text/javascript,export {}";',
      "require": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst p = require("./path-utils.js");',
      "require-renamed": 'import { createRequire } from "module";\nconst load = createRequire(import.meta.url);\nconst p = load("../../utils/paths.js");',
      "require-direct": 'import { createRequire } from "node:module";\nconst p = createRequire(import.meta.url)("./path-utils.js");',
      "require-member": 'import * as m from "node:module";\nconst r = m.createRequire(import.meta.url);\nconst p = r("./path-utils.js");',
      "require-variable": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst name = "./path-utils.js";\nconst p = require(name);',
      "require-escapes": 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const r = require;',
      "create-require-escapes": 'import { createRequire } from "node:module";\nexport const make = createRequire;',
      "unresolvable": 'import { x } from "hostkit-no-such-package";',
      "missing-file": 'import { x } from "./no-such-file.js";',
      "syntax-error": "this is not javascript",
    };
    for (const [name, code] of Object.entries(extra)) {
      const result = await checkPiRules(await fakePi(`reach-${name}`, fakeVersion(), allReal(), withRead(code)));
      assert.equal(result.ok, false, name);
      assert.equal(result.reason, "unverifiable", name);
      assert.match(result.details.join("\n"), /core\/tools\/read\.js/, name);
    }
    // 读不了的工具文件：这里用同名目录。
    const unreadable = await fakePi("reach-unreadable", fakeVersion(), allReal());
    await mkdir(path.join(unreadable.packageDir, "dist", "core", "tools", "broken.js"));
    const result = await checkPiRules(unreadable);
    assert.equal(result.reason, "unverifiable");
    assert.match(result.details[0], /无法读取 dist\/core\/tools\/broken\.js/);
  });

  test("references that do not reach a path module do not matter", async () => {
    await fakePi("reach-other", fakeVersion(), allReal());
    const code = [
      // 另一个 pi 包里的 path-utils.js 是另一个文件。
      `import { resolveReadPath } from ${JSON.stringify(spellings("reach-other")["file-url"][0])};`,
      'import { createRequire } from "node:module";',
      'import path from "node:path";',
      'import * as fs from "fs";',
      "const require = createRequire(import.meta.url);",
      'const os = require("node:os");',
      'const util = await import("node:util");',
      "// 注释里提到 ./path-utils.js 和 ../../utils/paths.js 不算引用",
      'export const text = "../../utils/paths.js";',
      "export const obj = { require: 1, createRequire: 2 };",
    ].join("\n");
    assert.deepEqual(await checkPiRules(await fakePi("reach-harmless", fakeVersion(), allReal(), withRead(code))), { ok: true });
  });

  test("the read tool's async path function is the one compared", async () => {
    const tools = `${reexport("tools")}export async function resolveReadPathAsync() { return "/elsewhere"; }\n`;
    const result = await checkPiRules(await fakePi("other-async-read", fakeVersion(), { ...allReal(), tools }));
    assert.equal(result.reason, "mismatch");
    assert.match(result.details.join("\n"), /读文件路径/);
  });

  test("a child that crashes, hangs or prints no result is unverifiable, and that result is not cached", async () => {
    const crash = await fakePi("crash", fakeVersion(), { ...allReal(), paths: "process.exit(3);\n" });
    const first = checkPiRules(crash);
    assert.equal((await first).reason, "unverifiable");
    assert.notEqual(checkPiRules(crash), first, "a crashed child is checked again on the next call");

    const silent = await fakePi("silent", fakeVersion(), { ...allReal(), paths: "console.log(\"noise\");\nprocess.exit(0);\n" });
    const quiet = await checkPiRules(silent);
    assert.equal(quiet.reason, "unverifiable");
    assert.match(quiet.details[0], /可识别/);

    const hang = await fakePi("hang", fakeVersion(), { ...allReal(), paths: "while (true) {}\n" });
    const { check, transient } = await runPiRulesChild(hang, 1_000);
    assert.equal(check.reason, "unverifiable");
    assert.equal(transient, true);
    assert.match(check.details[0], /1000 毫秒/);
  });

  test("pi's modules cannot forge the result, and their stdout does not disturb it", async () => {
    const write = (code) => `import { writeSync } from "node:fs";\n${reexport("paths")}${code}\n`;
    const forged = {
      // 旧的回传方式：stdout 中带固定前缀的一行。
      "forge-stdout": write('process.stdout.write("pi-hostkit-pirules-result {\\"ok\\":true}\\n", () => process.exit(0));'),
      // 写到结果管道但不知道本次标记。
      "forge-pipe": write('writeSync(3, "0123 {\\"ok\\":true}\\n"); process.exit(0);'),
      // 多写一行：结果管道不再是恰好一行。
      "extra-line": write('writeSync(3, "noise\\n");'),
    };
    for (const [name, paths] of Object.entries(forged)) {
      const result = await checkPiRules(await fakePi(name, fakeVersion(), { ...allReal(), paths }));
      assert.equal(result.reason, "unverifiable", name);
      assert.match(result.details[0], /可识别/, name);
    }
    const chatty = write('process.stdout.write("log without a newline"); console.log("pi-hostkit-pirules-result {}");');
    assert.deepEqual(await checkPiRules(await fakePi("chatty", fakeVersion(), { ...allReal(), paths: chatty })), { ok: true });
  });

  test("the result must be exactly one line carrying this run's nonce", () => {
    assert.deepEqual(parseChildResult('n1 {"ok":true}\n', "n1"), { ok: true });
    for (const output of ['n1 {"ok":true}', 'n1 {"ok":true}\nn1 {"ok":true}\n', 'n2 {"ok":true}\n', 'x\nn1 {"ok":true}\n', 'n1 {"ok":true,"x":1}\n', ""]) {
      assert.equal(parseChildResult(output, "n1"), undefined, JSON.stringify(output));
    }
  });

  test("a child whose host is gone exits on its own when it hangs on asynchronous work", async () => {
    const pi = await fakePi("async-hang", fakeVersion(), { ...allReal(), paths: "setInterval(() => {}, 1000);\nawait new Promise(() => {});\n" });
    // 直接拉起子进程，不由 runPiRulesChild 在超时后终止它。
    const child = spawn(process.execPath, [...PIRULES_CHILD_EXEC_ARGV, path.join(import.meta.dirname, "..", "dist", "pirules-child.js"), pi.packageDir, pi.version, "1000"], {
      stdio: ["pipe", "ignore", "ignore", "pipe"],
    });
    child.stdin.end("nonce\n");
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const [code] = await new Promise((resolve) => child.once("exit", (...args) => resolve(args)));
    clearTimeout(timer);
    assert.equal(code, 3);
  });

  test("a different path rule is a mismatch, with a bounded list of details", async () => {
    const result = await checkPiRules(await fakePi("other-paths", fakeVersion(), { ...allReal(), tools: otherResolveToCwd() }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "mismatch");
    assert.equal(result.details.length, 21);
    assert.match(result.details[0], /工具路径/);
    assert.match(result.details[20], /^另有 \d+ 处不一致$/);
  });
});
