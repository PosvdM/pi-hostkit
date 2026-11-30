import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { checkPiRules, PI_PACKAGE_NAME } from "../dist/index.js";
import { piInstall, tempDir } from "./helpers.mjs";

const MODULES = {
  args: "dist/cli/args.js",
  paths: "dist/utils/paths.js",
  tools: "dist/core/tools/path-utils.js",
  agentDir: "dist/cli/agent-dir-arg.js",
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

/**
 * 假的 pi 包：`modules` 的键是 MODULES 里的名字，值为 "real" 时转导出所装 pi 的同名模块，
 * 为字符串时作为模块源码，没有列出的模块不创建。
 */
async function fakePi(name, version, modules) {
  const packageDir = path.join(root, name);
  await mkdir(packageDir, { recursive: true });
  await writeFile(path.join(packageDir, "package.json"), JSON.stringify({ name: PI_PACKAGE_NAME, version, type: "module", bin: { pi: "cli.js" } }));
  await writeFile(path.join(packageDir, "cli.js"), "");
  for (const [key, source] of Object.entries(modules)) {
    const file = path.join(packageDir, ...MODULES[key].split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, source === "real" ? `export * from ${JSON.stringify(realUrl(MODULES[key]))};\n` : source);
  }
  return { packageDir, cliEntry: path.join(packageDir, "cli.js"), version, supported: true };
}

const realAgentDir = () => (real.version.startsWith("1.5.") || real.version.startsWith("1.6.") ? undefined : "real");
/** 与所装 pi 同一类的版本号：所装 pi 有 --agent-dir 预解析时为 1.7.0，否则为 1.6.9。 */
const fakeVersion = () => (realAgentDir() ? "1.7.0" : "1.6.9");
const allReal = () => ({ args: "real", paths: "real", tools: "real", ...(realAgentDir() ? { agentDir: "real" } : {}) });

describe("checkPiRules", () => {
  test("the installed pi matches hostkit's rules, without changing process.env", async () => {
    const env = JSON.stringify(process.env);
    const result = await checkPiRules(real);
    assert.deepEqual(result, { ok: true });
    assert.equal(JSON.stringify(process.env), env);
  });

  test("results are cached per package directory and version", async () => {
    const first = checkPiRules(real);
    assert.equal(checkPiRules({ ...real }), first);
    assert.notEqual(checkPiRules({ ...real, version: `${real.version}-other` }), first);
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

  test("before 1.7.0 the module is optional and --agent-dir vectors are skipped", async () => {
    const { agentDir, ...rest } = allReal();
    assert.deepEqual(await checkPiRules(await fakePi("no-agent-dir-1.6", "1.6.9", rest)), { ok: true });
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
    const cases = {
      "missing-args": noArgs,
      "missing-export": { ...allReal(), tools: `export { resolveToCwd } from ${JSON.stringify(realUrl(MODULES.tools))};\n` },
      "throws-on-load": { ...allReal(), paths: "throw new Error(\"boom\");\n" },
      "shape": { ...allReal(), args: "export function parseArgs() { return {}; }\n" },
    };
    for (const [name, modules] of Object.entries(cases)) {
      const result = await checkPiRules(await fakePi(name, fakeVersion(), modules));
      assert.equal(result.ok, false, name);
      assert.equal(result.reason, "unverifiable", name);
      assert.ok(result.details.length > 0, name);
      if (name === "missing-args") assert.match(result.details[0], /args.js/);
    }
  });

  test("a different path rule is a mismatch, with a bounded list of details", async () => {
    const tools = `export * from ${JSON.stringify(realUrl(MODULES.tools))};\nexport function resolveToCwd() { return "/elsewhere"; }\n`;
    const result = await checkPiRules(await fakePi("other-paths", fakeVersion(), { ...allReal(), tools }));
    assert.equal(result.ok, false);
    assert.equal(result.reason, "mismatch");
    assert.equal(result.details.length, 21);
    assert.match(result.details[0], /工具路径/);
    assert.match(result.details[20], /^另有 \d+ 处不一致$/);
  });
});
