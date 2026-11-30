import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { isSupportedPiVersion } from "../dist/index.js";
import { TESTED_FILE, addVersion, latestRelease, lineOf, matrixVersions, parseTested } from "../scripts/pi-tested.mjs";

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
});
