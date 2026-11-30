import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import { normalizeWindowsShellPath, resolveReadToolPath, resolveToolPath } from "../dist/paths.js";
import { READ_PATH_VECTORS, WINDOWS_SHELL_PATH_VECTORS, toolPathCwds, toolPathInputs } from "../dist/pirules-vectors.js";
import { piInstall, tempDir } from "./helpers.mjs";

// hostkit 的路径函数与所装 pi 私有路径函数（dist/core/tools/path-utils.js、dist/utils/paths.js）的函数级
// 差分比对。运行时的 checkPiRules 不再加载这两个模块，改为在沙箱里实际执行工具（test/pirules.test.mjs）；
// 行为核对执行不了的向量（UNC，非 Windows 平台上的 /c/、/mnt/、/cygdrive/ 形式）只由这里在 CI 的 pi 版本上
// （名单中最旧和最新的版本）保证。

let root;
let cleanup;
let pi;
before(async () => {
  ({ dir: root, cleanup } = await tempDir("hostkit-pirules-paths-"));
  const install = await piInstall();
  const load = (relative) => import(pathToFileURL(path.join(install.packageDir, ...relative.split("/"))).href);
  const [tools, paths] = [await load("dist/core/tools/path-utils.js"), await load("dist/utils/paths.js")];
  pi = { resolveToCwd: tools.resolveToCwd, resolveReadPathAsync: tools.resolveReadPathAsync, normalizeWindowsShellPath: paths.normalizeWindowsShellPath };
});
after(() => cleanup());

/** 调用一侧的函数，把抛错也当作一种结果。 */
async function outcome(fn) {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function same(label, mine, theirs) {
  assert.equal(mine.error === undefined, theirs.error === undefined, `${label}：hostkit ${JSON.stringify(mine)}，pi ${JSON.stringify(theirs)}`);
  if (mine.error === undefined) assert.equal(mine.value, theirs.value, label);
}

describe("hostkit's path functions against the installed pi's private ones", () => {
  test("tool paths (resolveToCwd)", async () => {
    for (const cwd of toolPathCwds(root)) {
      for (const input of toolPathInputs(root)) {
        same(`${JSON.stringify(input)}（cwd ${cwd}）`, await outcome(() => resolveToolPath(input, cwd)), await outcome(() => pi.resolveToCwd(input, cwd)));
      }
    }
  });

  test("read paths (resolveReadPathAsync)", async () => {
    const dir = path.join(root, "read");
    await mkdir(dir, { recursive: true });
    for (const name of READ_PATH_VECTORS.files) await writeFile(path.join(dir, name), "x");
    for (const input of READ_PATH_VECTORS.inputs) {
      same(JSON.stringify(input), await outcome(() => resolveReadToolPath(input, dir)), await outcome(() => pi.resolveReadPathAsync(input, dir)));
    }
  });

  test("Windows shell paths (normalizeWindowsShellPath)", async () => {
    for (const input of WINDOWS_SHELL_PATH_VECTORS) {
      same(JSON.stringify(input), await outcome(() => normalizeWindowsShellPath(input)), await outcome(() => pi.normalizeWindowsShellPath(input)));
    }
  });
});
