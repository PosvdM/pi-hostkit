import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { isSupportedPiVersion } from "../dist/index.js";
import { TESTED_FILE, addVersion, bumpVersion, compareVersion, latestRelease, lineOf, matrixVersions, parseTested } from "../scripts/pi-tested.mjs";

const script = path.join(import.meta.dirname, "..", "scripts", "pi-tested.mjs");

describe("pi-tested.json", () => {
  test("the committed list is valid and every version is supported", () => {
    const entries = parseTested(readFileSync(TESTED_FILE, "utf8"));
    for (const [, version] of entries) assert.equal(isSupportedPiVersion(version), true, version);
  });

  test("CI tests the oldest and newest listed versions, sorted numerically", () => {
    const entries = parseTested(JSON.stringify({ tested: { "1.10": "1.10.2", "1.5": "1.5.0", "1.9": "1.9.0" } }));
    assert.deepEqual(entries.map(([line]) => line), ["1.5", "1.9", "1.10"]);
    assert.deepEqual(matrixVersions(entries), ["1.5.0", "1.10.2"]);
    assert.deepEqual(matrixVersions(parseTested(JSON.stringify({ tested: { "1.5": "1.5.0" } }))), ["1.5.0"]);
    // 次版本号很大时仍按数字排序，不会进位到主版本号。
    const big = parseTested(JSON.stringify({ tested: { "2.0": "2.0.0", "1.1000000": "1.1000000.0", "1.5": "1.5.0" } }));
    assert.deepEqual(big.map(([line]) => line), ["1.5", "1.1000000", "2.0"]);
  });

  test("the latest release skips prereleases, even when they are newer", () => {
    assert.equal(latestRelease(JSON.stringify(["1.5.0", "1.10.0", "1.9.3", "1.11.0-rc.1", "2.0.0-beta.1"])), "1.10.0");
    assert.equal(latestRelease(JSON.stringify("1.7.0")), "1.7.0");
    assert.equal(latestRelease(JSON.stringify(["1.1000000.0", "2.0.0", "1.999999.9"])), "2.0.0");
    assert.throws(() => latestRelease(JSON.stringify(["1.8.0-rc.1"])), /正式版/);
  });

  test("rejects malformed lists", () => {
    for (const bad of [
      {},
      { tested: {} },
      { tested: [] },
      { tested: { "1.5": "1.5.0" }, extra: 1 },
      { tested: { "1.5": "1.6.0" } },
      { tested: { "1.5": "1.5.0-rc.1" } },
      { tested: { "1": "1.0.0" } },
      { tested: { "1.5": 150 } },
      // 前导零：运行时按 SemVer 解析时不认这样的版本号。
      { tested: { "1.8": "1.8.01" } },
      { tested: { "01.8": "1.8.0" } },
      { tested: { "1.08": "1.8.0" } },
    ]) {
      assert.throws(() => parseTested(JSON.stringify(bad)), undefined, JSON.stringify(bad));
    }
  });

  test("adds a new minor line in order and refuses a listed one", () => {
    const entries = parseTested(JSON.stringify({ tested: { "1.5": "1.5.0", "1.6": "1.6.0" } }));
    assert.equal(addVersion(entries, "1.7.0"), `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.6": "1.6.0", "1.7": "1.7.0" } }, null, 2)}\n`);
    assert.throws(() => addVersion(entries, "1.6.1"), /1\.6/);
    assert.throws(() => lineOf("1.8.0-rc.1"));
    assert.equal(lineOf("1.10.3"), "1.10");
  });

  test("version numbers must be strict x.y.z without leading zeros, as the runtime parses them", () => {
    for (const bad of ["1.8.01", "01.8.0", "1.08.0", "1.8", "1.8.0-rc.1", "v1.8.0", "1.8.0+b", ""]) {
      assert.throws(() => lineOf(bad), /x\.y\.z/, bad);
    }
    assert.equal(lineOf("0.0.0"), "0.0");
    assert.equal(lineOf("1.10.3"), "1.10");
    const entries = parseTested(JSON.stringify({ tested: { "1.5": "1.5.0" } }));
    assert.throws(() => addVersion(entries, "1.8.01"), /x\.y\.z/);
    assert.throws(() => compareVersion(entries, "1.5.01"), /x\.y\.z/);
    assert.throws(() => bumpVersion(entries, "1.5.01"), /x\.y\.z/);
    assert.equal(latestRelease(JSON.stringify(["1.8.0", "1.8.01", "1.9.00"])), "1.8.0");
  });

  test("the command line refuses such a version and leaves the list unchanged", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hostkit-pi-tested-"));
    try {
      const file = path.join(dir, "pi-tested.json");
      const original = `${JSON.stringify({ tested: { "1.5": "1.5.0" } }, null, 2)}\n`;
      writeFileSync(file, original);
      const run = (...args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, PI_TESTED_FILE: file }, encoding: "utf8" });
      for (const args of [["add", "1.8.01"], ["bump", "1.5.01"], ["check", "1.8.01"], ["compare", "1.8.01"]]) {
        const result = run(...args);
        assert.equal(result.status, 1, args.join(" "));
        assert.match(result.stderr, /x\.y\.z/, args.join(" "));
      }
      assert.equal(readFileSync(file, "utf8"), original);
      // 名单里已有不合规的版本号时，matrix 也报错退出。
      writeFileSync(file, JSON.stringify({ tested: { "1.5": "1.5.00" } }));
      assert.equal(run("matrix").status, 1);
      writeFileSync(file, original);
      assert.equal(run("add", "1.8.0").status, 0);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { tested: { "1.5": "1.5.0", "1.8": "1.8.0" } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compares a version with the one listed on its minor line, and bumps only to a higher one", () => {
    const entries = parseTested(JSON.stringify({ tested: { "1.5": "1.5.0", "1.8": "1.8.1" } }));
    assert.equal(compareVersion(entries, "1.9.0"), "absent");
    assert.equal(compareVersion(entries, "1.8.2"), "newer");
    assert.equal(compareVersion(entries, "1.8.10"), "newer");
    assert.equal(compareVersion(entries, "1.8.1"), "same");
    assert.equal(compareVersion(entries, "1.8.0"), "older");
    assert.equal(bumpVersion(entries, "1.8.10"), `${JSON.stringify({ tested: { "1.5": "1.5.0", "1.8": "1.8.10" } }, null, 2)}\n`);
    assert.throws(() => bumpVersion(entries, "1.8.1"), /不低于/);
    assert.throws(() => bumpVersion(entries, "1.8.0"), /不低于/);
    assert.throws(() => bumpVersion(entries, "1.9.0"), /不在名单中/);
  });
});
