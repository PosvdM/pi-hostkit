import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  assertLocalFilesystem,
  checkPrivate,
  ensurePrivateDir,
  filesystemInfo,
  isSupportedPiVersion,
  locatePi,
  MIN_PI_VERSION,
  SUPPORTED_PI_RANGE,
  writePrivateFile,
} from "../dist/index.js";
import { isWin, piInstall, tempDir } from "./helpers.mjs";

let root;
let cleanup;
before(async () => {
  ({ dir: root, cleanup } = await tempDir("hostkit-misc-"));
});
after(() => cleanup());

describe("secrets", () => {
  test("ensurePrivateDir creates and tightens; writePrivateFile is exclusive and private", async () => {
    const dir = path.join(root, "secret", "nested");
    await ensurePrivateDir(dir);
    assert.deepEqual(await checkPrivate(dir), { ok: true });
    if (!isWin) {
      chmodSync(dir, 0o755);
      assert.equal((await checkPrivate(dir)).ok, false);
      await ensurePrivateDir(dir);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
    const file = path.join(dir, "host.key");
    await writePrivateFile(file, Buffer.from("secret"));
    assert.deepEqual(await checkPrivate(file), { ok: true });
    if (!isWin) assert.equal(statSync(file).mode & 0o777, 0o600);
    await assert.rejects(writePrivateFile(file, Buffer.from("again")), { code: "EEXIST" });
  });

  test("checkPrivate reports a readable file", async () => {
    const file = path.join(root, "open.txt");
    writeFileSync(file, "x");
    if (isWin) {
      // Default ACLs in the temp directory inherit from the parent.
      assert.equal((await checkPrivate(file)).ok, false);
    } else {
      chmodSync(file, 0o644);
      const check = await checkPrivate(file);
      assert.equal(check.ok, false);
      assert.match(check.problem, /wider than 600/);
    }
  });
});

describe("secrets: extra rules", () => {
  test("writePrivateFile refuses a parent directory that is not private", async () => {
    const dir = path.join(root, "public-parent");
    mkdirSync(dir, { recursive: true });
    if (!isWin) chmodSync(dir, 0o755);
    await assert.rejects(writePrivateFile(path.join(dir, "k"), Buffer.from("x")), { code: "EHOSTKIT_NOT_PRIVATE" });
  });

  test("macOS: an extended ACL makes a 0600 file not private; ensurePrivateDir removes it from the directory", { skip: process.platform !== "darwin" }, async () => {
    const dir = path.join(root, "acl");
    await ensurePrivateDir(dir);
    const file = path.join(dir, "k");
    await writePrivateFile(file, Buffer.from("x"));
    execFileSync("chmod", ["+a", "everyone allow read", file]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const check = await checkPrivate(file);
    assert.equal(check.ok, false);
    assert.match(check.problem, /extended ACL/);
    execFileSync("chmod", ["+a", "everyone allow list,search", dir]);
    assert.equal((await checkPrivate(dir)).ok, false);
    await ensurePrivateDir(dir);
    assert.deepEqual(await checkPrivate(dir), { ok: true });
  });
});

describe("local file system", () => {
  test("temp directory is local; missing paths use the nearest ancestor", () => {
    assert.equal(filesystemInfo(root).local, true);
    assert.equal(filesystemInfo(path.join(root, "missing", "deeper")).path, root);
    assertLocalFilesystem(path.join(root, "x"));
  });
});

describe("locatePi", () => {
  test("version range is >=1.5.0 with no upper bound and no prereleases", () => {
    assert.equal(MIN_PI_VERSION, "1.5.0");
    assert.equal(SUPPORTED_PI_RANGE, ">=1.5.0");
    for (const v of ["1.5.0", "1.5.12", "1.6.9", "1.7.0", "1.10.0", "2.0.0", "10.0.0", "1.7.0+build", "1.7.0+build.5-x"]) {
      assert.equal(isSupportedPiVersion(v), true, v);
    }
    for (const v of ["0.99.9", "1.4.9", "1.4.99", "1.5.0-rc.1", "1.7.0-beta.1", "1.4.0-rc.1", "1.7", "v1.7.0", "", "1.7.0-rc..1"]) {
      assert.equal(isSupportedPiVersion(v), false, v);
    }
  });

  test("unsupported versions carry a reason; malformed SemVer is unparseable", async () => {
    const { piUnsupportedReason } = await import("../dist/locate.js");
    const reasons = {
      "1.7.0": undefined,
      "1.7.0+build": undefined,
      "1.4.9+build": "too-old",
      "1.4.0-rc.1": "too-old",
      "1.7.0-rc.1": "prerelease",
      "1.7.0-rc.1+build": "prerelease",
      "1.7.0-0.x-y": "prerelease",
      "1.7.0-rc..1": "unparseable",
      "1.7.0-rc.": "unparseable",
      "1.7.0-": "unparseable",
      "1.7.0-01": "unparseable",
      "1.7.0+": "unparseable",
      "1.7.0+a..b": "unparseable",
      "01.7.0": "unparseable",
      "1.07.0": "unparseable",
      "1.7.0.1": "unparseable",
      " 1.7.0": "unparseable",
    };
    for (const [v, reason] of Object.entries(reasons)) assert.equal(piUnsupportedReason(v), reason, v);
  });

  test("piPath accepts the package directory or cli.js", async () => {
    const pi = await piInstall();
    assert.equal(pi.supported, true, `tests need pi ${SUPPORTED_PI_RANGE}, found ${pi.version}`);
    if (process.env.HOSTKIT_TEST_PI_VERSION) assert.equal(pi.version, process.env.HOSTKIT_TEST_PI_VERSION);
    const byDir = await locatePi({ piPath: pi.packageDir });
    const byCli = await locatePi({ piPath: pi.cliEntry });
    assert.deepEqual(byDir, pi);
    assert.deepEqual(byCli, pi);
    assert.match(pi.cliEntry, /dist[\\/]bundle[\\/]cli\.js$/);
  });

  test("rejects a directory that is not the pi package", async () => {
    const dir = path.join(root, "not-pi");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "other" }));
    await assert.rejects(locatePi({ piPath: dir }), { code: "EHOSTKIT_PI_NOT_FOUND" });
    await assert.rejects(locatePi({ piPath: path.join(root, "nope") }), { code: "EHOSTKIT_PI_NOT_FOUND" });
  });

  test("finds an automatic installation", { skip: !!process.env.PI_PACKAGE }, async () => {
    const pi = await locatePi();
    assert.equal(pi.supported, true);
  });
});
