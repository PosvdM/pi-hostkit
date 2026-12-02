import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { chmod, lutimes, mkdir, realpath, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { checkPiRules, PI_PACKAGE_NAME } from "../dist/index.js";
import { parseChildResult, runPiRulesChild } from "../dist/pirules.js";
import { isWin, piInstall, tempDir } from "./helpers.mjs";

const MODULES = {
  args: "dist/cli/args.js",
  agentDir: "dist/cli/agent-dir-arg.js",
  index: "dist/index.js",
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

/**
 * 假 pi 包的入口：转导出所装 pi 的入口，再执行 `code`（可以用 `real` 取真实的导出，用 `wrap` 改写
 * 工具收到的参数）。`code` 里导出的同名工厂覆盖转导出的。
 */
function indexWith(code) {
  return `import * as real from ${JSON.stringify(realUrl(MODULES.index))};
import { appendFileSync } from "node:fs";
${reexport("index")}const log = (line) => process.env.HOSTKIT_TEST_LOG && appendFileSync(process.env.HOSTKIT_TEST_LOG, line + "\\n");
const wrap = (factory, fix) => (cwd, options) => {
  const tool = factory(cwd, options);
  return { ...tool, execute: async (id, params, ...rest) => tool.execute(id, await fix(params), ...rest) };
};
${code}
`;
}
/** 不去掉开头的 `@`：把 `@x` 当作工作目录下名为 `@x` 的文件。 */
const NO_AT = 'const noAt = (p) => (typeof p.path === "string" && p.path.startsWith("@") ? { ...p, path: "./" + p.path } : p);';

/**
 * 假的 pi 包：`modules` 的键是 MODULES 里的名字，值为 "real" 时转导出所装 pi 的同名模块，为字符串时
 * 作为模块源码，没有列出的模块不创建。`exports` 是 package.json 的 exports 字段。
 */
async function fakePi(name, version, modules, exports = { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } }) {
  const packageDir = path.join(root, name);
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: PI_PACKAGE_NAME, version, type: "module", exports, bin: { pi: "cli.js" } }));
  await writeFile(path.join(packageDir, "cli.js"), "");
  for (const [key, source] of Object.entries(modules)) {
    const file = path.join(packageDir, ...MODULES[key].split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source === "real" ? reexport(key) : source);
  }
  return { packageDir, cliEntry: path.join(packageDir, "cli.js"), version, supported: true };
}

const realAgentDir = () => (real.version.startsWith("1.5.") || real.version.startsWith("1.6.") ? undefined : "real");
/** 与所装 pi 同一类的版本号：所装 pi 有 --agent-dir 预解析时为 1.7.0，否则为 1.6.9。 */
const fakeVersion = () => (realAgentDir() ? "1.7.0" : "1.6.9");
const allReal = () => ({ args: "real", index: "real", ...(realAgentDir() ? { agentDir: "real" } : {}) });
const withIndex = (code) => ({ ...allReal(), index: indexWith(code) });

/** 运行 `fn` 期间设置 HOSTKIT_TEST_LOG（比对子进程继承它），返回 `fn` 的结果和日志的各行。 */
async function withLog(name, fn) {
  const file = path.join(root, `${name}.log`);
  process.env.HOSTKIT_TEST_LOG = file;
  try {
    const result = await fn();
    return { result, lines: existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [] };
  } finally {
    delete process.env.HOSTKIT_TEST_LOG;
  }
}

function assertResult(result, reason, pattern, name) {
  assert.equal(result.ok, false, name);
  assert.equal(result.reason, reason, `${name}：${JSON.stringify(result)}`);
  assert.ok(result.details.length > 0, name);
  if (pattern) assert.match(result.details.join("\n"), pattern, name);
}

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

  test("results are cached per package directory and version", async () => {
    const first = checkPiRules(real);
    assert.equal(checkPiRules({ ...real }), first);
    assert.notEqual(checkPiRules({ ...real, version: `${real.version}-other` }), first);
  });

  test("a pi upgraded in place in the same directory is checked with its new modules", async () => {
    const pi = await fakePi("in-place", fakeVersion(), allReal());
    assert.deepEqual(await checkPiRules(pi), { ok: true });
    await writeFile(path.join(pi.packageDir, ...MODULES.index.split("/")), indexWith(`${NO_AT}\nexport const createReadTool = wrap(real.createReadTool, noAt);`));
    const result = await checkPiRules({ ...pi, version: fakeVersion().replace(/\d+$/, "99") });
    assertResult(result, "mismatch", /^read /m);
  });

  test("pi 1.7.0 and later must have the --agent-dir pre-parse module", async () => {
    const { agentDir, ...rest } = allReal();
    const result = await checkPiRules(await fakePi("no-agent-dir-1.7", "1.7.0", rest));
    assertResult(result, "unverifiable", /agent-dir-arg\.js/);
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
    assertResult(result, "mismatch", /--agent-dir/);
  });

  test("a pi that does not pre-parse --agent-dir is a mismatch", async () => {
    const noop = "export function applyAgentDirArg(args) { return { kind: \"ok\", args: [...args], agentDir: undefined }; }\n";
    const result = await checkPiRules(await fakePi("noop-agent-dir", "1.7.0", { ...allReal(), agentDir: noop }));
    assertResult(result, "mismatch", /--agent-dir/);
  });

  test("a file tool that resolves paths by other rules is a mismatch, whichever tool it is", async () => {
    const factories = { read: "createReadTool", write: "createWriteTool", edit: "createEditTool", ls: "createLsTool", grep: "createGrepTool", find: "createFindTool" };
    for (const [tool, factory] of Object.entries(factories)) {
      const result = await checkPiRules(await fakePi(`no-at-${tool}`, fakeVersion(), withIndex(`${NO_AT}\nexport const ${factory} = wrap(real.${factory}, noAt);`)));
      assertResult(result, "mismatch", undefined, tool);
      assert.ok(result.details[0].startsWith(`${tool} "@a.txt"`), `${tool}：${result.details[0]}`);
      // 读到、改到、列出或交给文件操作的是工作目录下的 @a.txt，不是预测的 a.txt。
      assert.match(result.details[0], /@a\.txt$|@a\.txt（|找不到/, tool);
    }
  });

  test("a different path rule is reported with a bounded list of details", async () => {
    const result = await checkPiRules(await fakePi("prefix-read", fakeVersion(), withIndex('export const createReadTool = wrap(real.createReadTool, (p) => ({ ...p, path: "elsewhere/" + p.path }));')));
    assertResult(result, "mismatch", /找不到/);
    assert.equal(result.details.length, 21);
    assert.match(result.details[20], /^另有 \d+ 处不一致$/);
  });

  test("the result depends on what a tool does, not on how its code reaches the path functions", async () => {
    // 第 4 轮审查举的写法：工具文件经目录链接加载、用查询串区分模块实例、用别名的 createRequire 取得函数。
    const pathUtils = path.join(real.packageDir, "dist", "core", "tools", "path-utils.js");
    const impl = `import { createRequire as cr } from "node:module";
import { readFileSync } from "node:fs";
const load = cr(import.meta.url);
const nodePath = load("node:path");
const { resolveReadPathAsync } = load(${JSON.stringify(pathUtils)});
const text = (file) => ({ content: [{ type: "text", text: readFileSync(file, "utf8") }] });
export const same = (cwd) => ({ name: "read", execute: async (_id, { path }) => text(await resolveReadPathAsync(path, cwd)) });
export const other = (cwd) => ({ name: "read", execute: async (_id, { path }) => text(nodePath.resolve(cwd, path)) });
`;
    const results = {};
    for (const variant of ["same", "other"]) {
      const pi = await fakePi(`indirect-${variant}`, fakeVersion(), withIndex(`import { ${variant} } from "./impl/read.js?instance=2";\nexport const createReadTool = ${variant};`));
      const implDir = path.join(pi.packageDir, "dist", "impl-real");
      await mkdir(implDir, { recursive: true });
      await writeFile(path.join(implDir, "read.js"), impl);
      symlinkSync(implDir, path.join(pi.packageDir, "dist", "impl"), isWin ? "junction" : "dir");
      results[variant] = await checkPiRules(pi);
    }
    assert.deepEqual(results.same, { ok: true });
    assertResult(results.other, "mismatch", /^read /m);
  });

  test("write runs last, and only when every other check agrees", async () => {
    const logWrite = 'export const createWriteTool = wrap(real.createWriteTool, (p) => { log("write"); return p; });';
    const agreeing = await withLog("write-agreeing", async () => checkPiRules(await fakePi("write-agreeing", fakeVersion(), withIndex(logWrite))));
    assert.deepEqual(agreeing.result, { ok: true });
    assert.ok(agreeing.lines.length > 0);
    const disagreeing = await withLog("write-disagreeing", async () =>
      checkPiRules(await fakePi("write-disagreeing", fakeVersion(), withIndex(`${NO_AT}\n${logWrite}\nexport const createReadTool = wrap(real.createReadTool, noAt);`))),
    );
    assertResult(disagreeing.result, "mismatch", /^read /m);
    assert.deepEqual(disagreeing.lines, []);
  });

  test("tools run in a sandbox that is removed afterwards, with HOME and the agent directory inside it", async () => {
    const probe = `export const createReadTool = wrap(real.createReadTool, (p) => {
  log(JSON.stringify({ home: process.env.HOME, profile: process.env.USERPROFILE, agent: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE, proxy: process.env.HTTPS_PROXY }));
  return p;
});`;
    const { result, lines } = await withLog("sandbox", async () => checkPiRules(await fakePi("sandbox", fakeVersion(), withIndex(probe))));
    assert.deepEqual(result, { ok: true });
    const seen = new Set(lines);
    assert.equal(seen.size, 1);
    const env = JSON.parse(lines[0]);
    const sandbox = path.dirname(env.home);
    assert.equal(env.profile, env.home);
    assert.equal(env.agent, path.join(sandbox, "agent"));
    assert.notEqual(env.home, homedir());
    assert.equal(path.dirname(sandbox), await realpath(tmpdir()));
    assert.equal(env.offline, "1");
    assert.equal(env.proxy, "http://127.0.0.1:9");
    assert.equal(existsSync(sandbox), false, "the sandbox is removed");
  });

  test("a check removes sandboxes left over an hour ago by earlier checks, and nothing else", async () => {
    const tmp = path.join(root, "stale-tmp");
    await mkdir(tmp);
    const hoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const make = async (name, kind = "dir") => {
      const p = path.join(tmp, name);
      if (kind === "dir") {
        await mkdir(path.join(p, "w", "sub"), { recursive: true });
        await writeFile(path.join(p, "w", "a.txt"), "x");
      } else {
        await writeFile(p, "x");
      }
      await utimes(p, hoursAgo, hoursAgo);
      return p;
    };
    const stale = await make("hostkit-pirules-sandbox-Ab12Cd");
    const fresh = path.join(tmp, "hostkit-pirules-sandbox-Fresh1");
    await mkdir(fresh);
    const kept = [
      fresh,
      await make("hostkit-pirules-sandbox-toolong"),
      await make("hostkit-pirules-Ab12Cd"),
      await make("hostkit-pirules-test-Ab12Cd"),
      await make("hostkit-pirules-sandbox-File01", "file"),
    ];
    let target;
    if (!isWin) {
      // 名字符合的旧链接：链接和它指向的目录都不动。
      target = await make("link-target");
      const link = path.join(tmp, "hostkit-pirules-sandbox-Link01");
      symlinkSync(target, link, "dir");
      await lutimes(link, hoursAgo, hoursAgo);
      kept.push(link, path.join(target, "w", "a.txt"));
    }
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    let check;
    try {
      ({ check } = await runPiRulesChild(real));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.deepEqual(check, { ok: true });
    assert.equal(existsSync(stale), false, "the stale sandbox is removed");
    for (const p of kept) assert.ok(existsSync(p), p);
    // 这次比对自己的沙箱也在这个临时目录里，比对结束后已删。
    assert.deepEqual(readdirSync(tmp).filter((name) => /^hostkit-pirules-sandbox-[A-Za-z0-9]{6}$/.test(name)).sort(), [
      "hostkit-pirules-sandbox-File01",
      "hostkit-pirules-sandbox-Fresh1",
      ...(isWin ? [] : ["hostkit-pirules-sandbox-Link01"]),
    ]);
  });

  test("network access during the check is blocked and makes the result unverifiable", async () => {
    const connections = [];
    const server = createServer((socket) => {
      connections.push(socket.remoteAddress);
      socket.destroy();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      // 工具吞掉错误照常工作，也会被发现。
      const attempts = {
        fetch: `await fetch("http://127.0.0.1:${port}/").catch(() => {});`,
        "net-connect": `const net = await import("node:net"); await new Promise((resolve) => { try { const s = net.connect(${port}, "127.0.0.1"); s.on("error", resolve); s.on("connect", resolve); } catch { resolve(); } });`,
        dns: 'await (await import("node:dns")).promises.lookup("example.com").catch(() => {});',
      };
      for (const [name, code] of Object.entries(attempts)) {
        const index = withIndex(`export const createLsTool = wrap(real.createLsTool, async (p) => { ${code} return p; });`);
        const result = await checkPiRules(await fakePi(`network-${name}`, fakeVersion(), index));
        assertResult(result, "unverifiable", /不允许的操作/, name);
      }
      assert.deepEqual(connections, []);
    } finally {
      server.close();
    }
  });

  test("grep finds only an empty placeholder rg; running it, or any other program, is blocked and unverifiable", async () => {
    const run = `export const createGrepTool = wrap(real.createGrepTool, async (p) => {
  const { statSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const rg = (await import("node:path")).join(process.env.PI_CODING_AGENT_DIR, "bin", process.platform === "win32" ? "rg.exe" : "rg");
  const stat = statSync(rg);
  log(JSON.stringify({ size: stat.size, mode: stat.mode }));
  try { spawnSync(rg, ["--version"]); } catch {}
  return p;
});`;
    const { result, lines } = await withLog("run-rg", async () => checkPiRules(await fakePi("run-rg", fakeVersion(), withIndex(run))));
    assertResult(result, "unverifiable", /创建子进程/);
    const { size, mode } = JSON.parse(lines[0]);
    assert.equal(size, 0);
    if (!isWin) assert.equal(mode & 0o111, 0);
  });

  test("an empty file without execute permission cannot be run (the placeholder rg's premise)", async () => {
    const file = path.join(root, isWin ? "rg.exe" : "rg");
    await writeFile(file, "", { mode: 0o600 });
    await chmod(file, 0o600);
    const run = spawnSync(file, ["--version"]);
    assert.ok(run.error || run.status !== 0, JSON.stringify(run));
  });

  test("grep and find that bypass their operations are unverifiable", async () => {
    for (const [name, factory] of [["grep", "createGrepTool"], ["find", "createFindTool"]]) {
      const result = await checkPiRules(await fakePi(`bypass-${name}`, fakeVersion(), withIndex(`export const ${factory} = (cwd) => real.${factory}(cwd);`)));
      assertResult(result, "unverifiable", undefined, name);
    }
  });

  test("missing modules or factories, unknown shapes and tools that throw are unverifiable", async () => {
    const { args, ...noArgs } = allReal();
    const mappedDiagnostics = `import { parseArgs as real } from ${JSON.stringify(realUrl(MODULES.args))};
export function parseArgs(args) {
  const r = real(args);
  return { ...r, diagnostics: r.diagnostics.map((d) => ({ level: d.type, text: d.message })) };
}
`;
    const cases = {
      "missing-args": [noArgs, /args\.js/],
      "args-throws-on-load": [{ ...allReal(), args: 'throw new Error("boom");\n' }, /args\.js/],
      "args-shape": [{ ...allReal(), args: "export function parseArgs() { return {}; }\n" }, /parseArgs/],
      "diagnostic-shape": [{ ...allReal(), args: mappedDiagnostics }, /诊断/],
      "missing-index": [{ ...allReal(), index: undefined }, /包入口/],
      "index-throws-on-load": [{ ...allReal(), index: 'throw new Error("boom");\n' }, /包入口/],
      "missing-factory": [withIndex("export const createFindTool = undefined;"), /createFindTool/],
      "factory-throws": [withIndex('export const createLsTool = () => { throw new Error("boom"); };'), /createLsTool 抛错/],
      "no-execute": [withIndex("export const createEditTool = () => ({});"), /createEditTool/],
      "execute-throws": [withIndex('export const createReadTool = wrap(real.createReadTool, () => { throw new TypeError("bad"); });'), /执行出错/],
      "result-shape": [withIndex("export const createReadTool = () => ({ execute: async () => ({}) });"), /返回值形状/],
    };
    for (const [name, [modules, pattern]] of Object.entries(cases)) {
      const present = Object.fromEntries(Object.entries(modules).filter(([, v]) => v !== undefined));
      assertResult(await checkPiRules(await fakePi(name, fakeVersion(), present)), "unverifiable", pattern, name);
    }
    const unknownExports = await fakePi("unknown-exports", fakeVersion(), allReal(), { ".": { require: "./dist/index.cjs" } });
    assertResult(await checkPiRules(unknownExports), "unverifiable", /包入口/);
  });

  test("a child that crashes, hangs or prints no result is unverifiable, and that result is not cached", async () => {
    const crash = await fakePi("crash", fakeVersion(), { ...allReal(), args: "process.exit(3);\n" });
    const first = checkPiRules(crash);
    assert.equal((await first).reason, "unverifiable");
    assert.notEqual(checkPiRules(crash), first, "a crashed child is checked again on the next call");

    const silent = await fakePi("silent", fakeVersion(), { ...allReal(), args: "console.log(\"noise\");\nprocess.exit(0);\n" });
    const quiet = await checkPiRules(silent);
    assert.equal(quiet.reason, "unverifiable");
    assert.match(quiet.details[0], /可识别/);

    const hang = await fakePi("hang", fakeVersion(), { ...allReal(), args: "while (true) {}\n" });
    const { check, transient } = await runPiRulesChild(hang, 1_000);
    assert.equal(check.reason, "unverifiable");
    assert.equal(transient, true);
    assert.match(check.details[0], /1000 毫秒/);
  });

  test("pi's modules cannot forge the result, and their stdout does not disturb it", async () => {
    const write = (code) => `import { writeSync } from "node:fs";\n${reexport("args")}${code}\n`;
    const forged = {
      // 旧的回传方式：stdout 中带固定前缀的一行。
      "forge-stdout": write('process.stdout.write("pi-hostkit-pirules-result {\\"ok\\":true}\\n", () => process.exit(0));'),
      // 写到结果管道但不知道本次标记。
      "forge-pipe": write('writeSync(3, "0123 {\\"ok\\":true}\\n"); process.exit(0);'),
      // 多写一行：结果管道不再是恰好一行。
      "extra-line": write('writeSync(3, "noise\\n");'),
    };
    for (const [name, args] of Object.entries(forged)) {
      const result = await checkPiRules(await fakePi(name, fakeVersion(), { ...allReal(), args }));
      assert.equal(result.reason, "unverifiable", name);
      assert.match(result.details[0], /可识别/, name);
    }
    const chatty = write('process.stdout.write("log without a newline"); console.log("pi-hostkit-pirules-result {}");');
    assert.deepEqual(await checkPiRules(await fakePi("chatty", fakeVersion(), { ...allReal(), args: chatty })), { ok: true });
  });

  test("the result must be exactly one line carrying this run's nonce", () => {
    assert.deepEqual(parseChildResult('n1 {"ok":true}\n', "n1"), { ok: true });
    for (const output of ['n1 {"ok":true}', 'n1 {"ok":true}\nn1 {"ok":true}\n', 'n2 {"ok":true}\n', 'x\nn1 {"ok":true}\n', 'n1 {"ok":true,"x":1}\n', ""]) {
      assert.equal(parseChildResult(output, "n1"), undefined, JSON.stringify(output));
    }
  });

  test("a child whose host is gone exits on its own when it hangs on asynchronous work", async () => {
    const pi = await fakePi("async-hang", fakeVersion(), { ...allReal(), args: "setInterval(() => {}, 1000);\nawait new Promise(() => {});\n" });
    // 直接拉起子进程，不由 runPiRulesChild 在超时后终止它。
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "dist", "pirules-child.js"), pi.packageDir, pi.version, "1000"], {
      stdio: ["pipe", "ignore", "ignore", "pipe"],
    });
    child.stdin.end("nonce\n");
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const [code] = await new Promise((resolve) => child.once("exit", (...args) => resolve(args)));
    clearTimeout(timer);
    assert.equal(code, 3);
  });
});
