import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { isSupportedPiVersion } from "../dist/index.js";
import { TESTED_FILE, addVersion, lineOf, matrixVersions, parseTested } from "../scripts/pi-tested.mjs";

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
