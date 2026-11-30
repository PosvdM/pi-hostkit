import path from "node:path";
import { pathToFileURL } from "node:url";

// 差分向量：hostkit 照搬的 pi 规则（参数解析、工具路径）与 pi 自己的实现逐项比对时用的输入。
// test/piargs.test.mjs、test/paths.test.mjs 和运行时的 checkPiRules（src/pirules.ts）共用这一份。
// 修改 src/piargs.ts 或 src/paths.ts 的规则时，在这里补上能区分新旧规则的输入。

/** `parsePiArgs` 与 pi 解析结果逐项比较的字段。 */
export const PI_ARGS_FIELDS = [
  "mode",
  "session",
  "sessionId",
  "fork",
  "continue",
  "resume",
  "noSession",
  "help",
  "version",
  "print",
  "export",
  "listModels",
] as const;

/** 参数解析的输入。`sessionFile` 是一个绝对路径，用作 `--session` 的值。 */
export function argsVectors(sessionFile: string): string[][] {
  const abs = sessionFile;
  return [
    ["--mode", "rpc", "--session", abs],
    ["--mode", "rpc", "--continue", "--", "--session", abs],
    ["--mode", "rpc", "--session", abs, "--continue"],
    ["--mode", "rpc", `--session=${abs}`],
    ["--mode=rpc", "--session", abs],
    ["--mode", "rpc", "--session"],
    ["--mode", "--session", abs],
    ["--mode", "json", "--session", abs],
    ["--mode", "rpc", "--model", "--session", abs],
    ["--mode", "rpc", "--x-flag", "--session", abs],
    ["--mode", "rpc", "--x-flag", "value", "--session", abs],
    ["--mode", "rpc", "--x-flag", "@file", "--session", abs],
    ["--mode", "rpc", "-p", "--session", abs],
    ["--mode", "rpc", "-p", "message", "--session", abs],
    ["--mode", "rpc", "-p", "---x", "--session", abs],
    ["--mode", "rpc", "--list-models", "--session", abs],
    ["--mode", "rpc", "--list-models", "gpt", "--session", abs],
    ["--mode", "rpc", "--use-theme", "--session", abs],
    ["--mode", "rpc", "--tui-mode", "odd", "--session", abs],
    ["--mode", "rpc", "-n", "--session", abs],
    ["--mode", "rpc", "--session-id", "abc", "--session", abs],
    ["--mode", "rpc", "--fork", abs],
    ["--mode", "rpc", "--no-session", "--session", abs],
    ["--mode", "rpc", "-r", "-c", "-h", "-v", "--export", "out.html"],
    ["--mode", "rpc", "-zz", "--session", abs],
    ["--mode", "rpc", "-e", "--session", abs],
    ["--mode", "rpc", "--offline", "-ne", "-ns", "-np", "--no-themes", "-e", "/x/ext.ts", "--session", abs],
    ["--session", abs, "--mode"],
    ["--mode", "rpc", "--thinking", "bogus", "--session", abs],
    ["--mode", "rpc", "--tools", "+bash,read", "--session", abs],
    ["--mode", "rpc", "-t", "+bash,-read", "--session", abs],
    ["--mode", "rpc", "--tools", "+ba*", "--session", abs],
    ["--mode", "rpc", "--tools", "read, grep ,", "--session", abs],
    ["--mode", "rpc", "--exclude-tools", "+bash,read", "--session", abs],
    ["--mode", "rpc", "@notes.md", "--session", abs],
    ["--mode", "rpc", "--session", abs, "--", "@a", "b"],
    ["--mode", "rpc", "--session-id", "x", "--session", abs],
    // --agent-dir：pi 1.7.0 起在 parseArgs 之前取走它和它后面的一个参数；更早的版本把它当作未知选项。
    ...agentDirVectors(abs),
  ];
}

function agentDirVectors(abs: string): string[][] {
  const other = path.join(path.dirname(abs), "b.jsonl");
  return [
    // 两套规则下 --session 不同：1.7 起 --agent-dir 取走第二个 --session，更早的版本用第二个会话。
    ["--mode", "rpc", "--session", abs, "--agent-dir", "--session", other],
    ["--mode", "rpc", "--agent-dir", "-c", "--session", abs],
    ["--mode", "rpc", "--agent-dir", "/x", "--session", abs],
    ["--mode", "rpc", "--agent-dir", "--session", abs],
    ["--mode", "rpc", "--agent-dir", "@x", "--session", abs],
    ["--mode", "rpc", "--agent-dir", "-x", "--session", abs],
    ["--agent-dir", "--mode", "rpc", "--session", abs],
    ["--mode", "rpc", "--session", abs, "--agent-dir"],
    ["--mode", "rpc", "--session", abs, "--agent-dir", ""],
    ["--mode", "rpc", "--agent-dir=/x", "--session", abs],
    ["--mode", "rpc", "--agent-dir", "/x", "--agent-dir", "/y", "--session", abs],
    ["--mode", "rpc", "--session", abs, "--", "--agent-dir", "/x"],
    ["--mode", "rpc", "--session", abs, "--", "--agent-dir"],
    ["--mode", "rpc", "--agent-dir", "--", "--session", abs],
  ];
}

/** 工具路径参数（`resolveToolPath` 对照 pi `resolveToCwd`）。`root` 是一个存在的绝对目录。 */
export function toolPathInputs(root: string): string[] {
  return [
    "a.txt",
    "./dir/b.txt",
    "../up.txt",
    "dir/../c.txt",
    "@a.txt",
    "@@a.txt",
    "~",
    "~/notes.md",
    "@~/notes.md",
    "a\u00A0b.txt",
    "a\u2003b\u3000c.txt",
    "a\u202Fb.txt",
    " leading-space.txt",
    pathToFileURL(path.join(root, "via-url.txt")).href,
    path.join(root, "abs.txt"),
    "/c/Users/x.txt",
    "/mnt/d/data/y.txt",
    "/cygdrive/e/z.txt",
    "//server/share/x",
    "~\\win.txt",
  ];
}

/** 解析工具路径时用的工作目录。 */
export function toolPathCwds(root: string): string[] {
  return [root, path.join(root, "sub"), "~"];
}

/** 读文件路径：先在同一目录下创建 `files`，再用 `inputs` 比对 `resolveReadToolPath` 和 pi `resolveReadPathAsync`（内置 `read` 工具用的就是它）。 */
export const READ_PATH_VECTORS = {
  files: [
    "Screenshot 2026-01-01 at 10.00.00\u202FAM.png",
    "Capture d\u2019\u00E9cran.png".normalize("NFD"),
    "plain.txt",
    "e\u0301.txt", // 磁盘上是 NFD
  ],
  inputs: ["Screenshot 2026-01-01 at 10.00.00 AM.png", "Capture d'\u00E9cran.png", "plain.txt", "\u00E9.txt", "missing.txt"],
} as const;

/** `normalizeWindowsShellPath` 的输入。 */
export const WINDOWS_SHELL_PATH_VECTORS = ["/c/x", "/C", "/mnt/d/a/b", "/cygdrive/z/q", "/usr/bin", "//unc/x", "/c\\x", "c:/x", "/cc/x"] as const;
