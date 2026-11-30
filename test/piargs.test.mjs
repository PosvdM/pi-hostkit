import assert from "node:assert/strict";
import path from "node:path";
import { describe, test } from "node:test";
import { parsePiArgs, rpcSessionFile, hasOnlyExplicitSession } from "../dist/piargs.js";

// 与所装 pi 的差分比对在 test/pirules.test.mjs（checkPiRules），向量在 src/pirules-vectors.ts。

const abs = path.resolve("/tmp/s/a.jsonl");

describe("--agent-dir (pi 1.7.0 applyAgentDirArg)", () => {
  test("is taken with the next argument, whatever it looks like, before parseArgs", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "/x", "--session", abs]), { file: abs });
    assert.equal(parsePiArgs(["--mode", "rpc", "--agent-dir", "/x", "--session", abs]).agentDir, "/x");
    // --session 被当作 --agent-dir 的值，abs 变成消息。
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "--session", abs]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "@x", "--session", abs]), { file: abs });
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir", "-x", "--session", abs]), { file: abs });
    // --mode 被取走，rpc 变成消息，不是 RPC 模式。
    assert.deepEqual(rpcSessionFile(["--agent-dir", "--mode", "rpc", "--session", abs]), {});
    assert.equal(parsePiArgs(["--agent-dir", "/x", "--agent-dir", "/y"]).agentDir, "/y");
  });

  test("a missing or empty value makes pi exit", () => {
    for (const args of [["--mode", "rpc", "--session", abs, "--agent-dir"], ["--mode", "rpc", "--session", abs, "--agent-dir", ""]]) {
      assert.ok(parsePiArgs(args).errors.length > 0, JSON.stringify(args));
      assert.deepEqual(rpcSessionFile(args), {}, JSON.stringify(args));
    }
  });

  test("is not taken after -- or in the --agent-dir=value form", () => {
    assert.equal(parsePiArgs(["--mode", "rpc", "--session", abs, "--", "--agent-dir"]).errors.length, 0);
    assert.equal(parsePiArgs(["--mode", "rpc", "--agent-dir=/x", "--session", abs]).agentDir, undefined);
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--agent-dir=/x", "--session", abs]), { file: abs });
  });
});

describe("rpcSessionFile", () => {
  test("only an effective --session path in RPC mode counts", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs]), { file: abs });
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--continue", "--", "--session", abs]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", `--session=${abs}`]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "json", "--session", abs]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", "abc123"]), {}, "a session id, not a path");
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--no-session", "--session", abs]), {});
  });

  test("pi exits before opening the session: tool list errors, @file in RPC mode, --session-id with --session", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--tools", "+bash,read", "--session", abs]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "@notes.md", "--session", abs]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs, "--", "@a"]), {});
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session-id", "x", "--session", abs]), {});
  });

  test("paths that depend on the pi process are uncertain", () => {
    for (const value of ["rel/a.jsonl", "~/a.jsonl", "a.jsonl", ...(process.platform === "win32" ? ["\\s\\a.jsonl", "/c/s/a.jsonl"] : [])]) {
      assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", value]), { uncertain: true }, value);
    }
  });

  test("--session wins over --continue in pi, but spawnWriter refuses the combination", () => {
    assert.deepEqual(rpcSessionFile(["--mode", "rpc", "--session", abs, "--continue"]), { file: abs });
    assert.equal(hasOnlyExplicitSession(["--mode", "rpc", "--session", abs, "--continue"]), false);
    assert.equal(hasOnlyExplicitSession(["--mode", "rpc", "--session", abs]), true);
  });
});
