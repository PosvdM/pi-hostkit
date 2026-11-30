import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import { PI_ARG_RULES, parsePiArgs, rpcSessionFile, hasOnlyExplicitSession } from "../dist/piargs.js";

// 与所装 pi 的差分比对在 test/pirules.test.mjs（checkPiRules），向量在 src/pirules-vectors.ts。

const abs = path.resolve("/tmp/s/a.jsonl");
const other = path.resolve("/tmp/s/b.jsonl");

describe("--agent-dir (pi 1.7.0 applyAgentDirArg)", () => {
  test("is taken with the next argument, whatever it looks like, before parseArgs", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "/x", "--session", abs], "1.7"), { file: abs });
    assert.equal(parsePiArgs(["--mode", "rpc", "--agent-dir", "/x", "--session", abs], "1.7").agentDir, "/x");
    // --session 被当作 --agent-dir 的值，abs 变成消息。
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "--session", abs], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "@x", "--session", abs], "1.7"), { file: abs });
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "-x", "--session", abs], "1.7"), { file: abs });
    // --mode 被取走，rpc 变成消息，不是 RPC 模式。
    assert.deepEqual(rpcSessionFile(["--agent-dir", "--mode", "rpc", "--session", abs], "1.7"), {});
    assert.equal(parsePiArgs(["--agent-dir", "/x", "--agent-dir", "/y"], "1.7").agentDir, "/y");
  });

  test("a missing or empty value makes pi exit", () => {
    for (const args of [["--mode", "rpc", "--session", abs, "--agent-dir"], ["--mode", "rpc", "--session", abs, "--agent-dir", ""]]) {
      assert.ok(parsePiArgs(args, "1.7").errors.length > 0, JSON.stringify(args));
      assert.deepEqual(rpcSessionFile(args, "1.7"), {}, JSON.stringify(args));
    }
  });

  test("is not taken after -- or in the --agent-dir=value form", () => {
    assert.equal(parsePiArgs(["--mode", "rpc", "--session", abs, "--", "--agent-dir"], "1.7").errors.length, 0);
    assert.equal(parsePiArgs(["--mode", "rpc", "--agent-dir=/x", "--session", abs], "1.7").agentDir, undefined);
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir=/x", "--session", abs], "1.7"), { file: abs });
  });
});

describe("--agent-dir before pi 1.7.0 (no pre-parse)", () => {
  test("is an unknown option that takes the next argument only when it is not an option or @file", () => {
    assert.deepEqual(PI_ARG_RULES, ["1.5", "1.7"]);
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "/x", "--session", abs], "1.5"), { file: abs });
    assert.equal(parsePiArgs(["--mode", "rpc", "--agent-dir", "/x"], "1.5").agentDir, undefined);
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "--session", abs], "1.5"), { file: abs });
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs, "--agent-dir"], "1.5"), { file: abs });
  });

  test("the same arguments can name different sessions under the two rules", () => {
    const args = ["--mode", "rpc", "--session", abs, "--agent-dir", "--session", other];
    assert.deepEqual(rpcSessionFile(args, "1.7"), { file: abs });
    assert.deepEqual(rpcSessionFile(args, "1.5"), { file: other });
    const cont = ["--mode", "rpc", "--agent-dir", "-c", "--session", abs];
    assert.equal(hasOnlyExplicitSession(cont, "1.7"), true);
    assert.equal(hasOnlyExplicitSession(cont, "1.5"), false);
  });
});

describe("rpcSessionFile", () => {
  test("only an effective --session path in RPC mode counts", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs], "1.7"), { file: abs });
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--continue", "--", "--session", abs], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", `--session=${abs}`], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "json", "--session", abs], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", "abc123"], "1.7"), {}, "a session id, not a path");
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--no-session", "--session", abs], "1.7"), {});
  });

  test("pi exits before opening the session: tool list errors, @file in RPC mode, --session-id with --session", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--tools", "+bash,read", "--session", abs], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "@notes.md", "--session", abs], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs, "--", "@a"], "1.7"), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session-id", "x", "--session", abs], "1.7"), {});
  });

  test("paths that depend on the pi process are uncertain", () => {
    for (const value of ["rel/a.jsonl", "~/a.jsonl", "a.jsonl", ...(process.platform === "win32" ? ["\\s\\a.jsonl", "/c/s/a.jsonl"] : [])]) {
      assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", value], "1.7"), { uncertain: true }, value);
    }
  });

  test("--session wins over --continue in pi, but spawnWriter refuses the combination", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs, "--continue"], "1.7"), { file: abs });
    assert.equal(hasOnlyExplicitSession(["--mode", "rpc", "--session", abs, "--continue"], "1.7"), false);
    assert.equal(hasOnlyExplicitSession(["--mode", "rpc", "--session", abs], "1.7"), true);
  });
});
