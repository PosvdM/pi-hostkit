import path from "node:path";
import { pathToFileURL } from "node:url";

// 差分向量：hostkit 照搬的 pi 规则（参数解析、工具路径）与 pi 自己的实现逐项比对时用的输入。
// 运行时的 checkPiRules（src/pirules.ts）用参数解析的向量和工具行为核对的向量；工具路径函数的
// 差分向量（toolPathInputs 等）只在测试里与 pi 的私有函数比对（test/pirules-paths.test.mjs）。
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

/**
 * 工具路径参数（`resolveToolPath` 对照 pi `resolveToCwd`，只在测试里做函数级比对）。`root` 是一个
 * 存在的绝对目录。其中 UNC 和盘符形式的路径指向 `root` 之外，行为核对不执行它们，见 `toolBehaviorInputs`。
 */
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

/**
 * 工具行为核对的沙箱布局。`root` 是一个新建的空目录（真实路径），全部输入解析后都落在它下面：
 * 工作目录 `work` 和它的子目录 `sub`（`../` 最多退到 `root`），家目录 `home`（比对子进程把 HOME、
 * USERPROFILE 设为它，`~` 落在这里），读文件路径变体所在的 `read`，pi 的 agent 目录 `agent`
 * （PI_CODING_AGENT_DIR），比对子进程自己的工作目录 `proc`（与任何工具的工作目录都不同，工具改为相对
 * 进程的工作目录解析时读写落在这里），系统临时目录 `tmp`（TMPDIR、TEMP、TMP），以及比对建沙箱时写下的
 * 归属标记 `mark`（清理旧沙箱时凭它确认目录是比对建的）。
 */
export function behaviorSandbox(root: string) {
  const work = path.join(root, "w");
  return {
    root,
    work,
    sub: path.join(work, "sub"),
    read: path.join(work, "read"),
    home: path.join(root, "home"),
    agent: path.join(root, "agent"),
    proc: path.join(root, "p"),
    tmp: path.join(root, "tmp"),
    mark: path.join(root, ".hostkit-pirules-sandbox"),
  };
}

/** 创建工具时用的工作目录：`work`、`sub` 和 `~`（即沙箱的 `home`）。 */
export function toolBehaviorCwds(root: string): string[] {
  const box = behaviorSandbox(root);
  return [box.work, box.sub, "~"];
}

/**
 * 工具行为核对的路径输入，与 `toolPathInputs` 对应，但都指向沙箱 `root` 之内：绝对路径和
 * `file:` URL 用 `root` 下的文件构造；`platform` 为 win32 且 `root` 有盘符时，再用 `root` 自己的
 * Git Bash、WSL、Cygwin 形式构造盘符路径。UNC 路径（会访问网络），以及非 Windows 平台上的
 * `/c/…`、`/mnt/d/…`、`/cygdrive/e/…`（位于根目录下，不在沙箱里）不在其中，只由测试里的函数级
 * 比对覆盖。
 */
export function toolBehaviorInputs(root: string, platform: NodeJS.Platform = process.platform): string[] {
  const inputs = [
    ".",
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
    `@${path.join(root, "at-abs.txt")}`,
    "~\\win.txt",
  ];
  const drive = /^([A-Za-z]):\\(.*)$/.exec(root);
  if (platform === "win32" && drive) {
    const letter = drive[1]!.toLowerCase();
    const rest = drive[2]!.replaceAll("\\", "/");
    inputs.push(
      `/${letter}/${rest}/drive-a.txt`,
      `/${letter.toUpperCase()}/${rest}/drive-b.txt`,
      `/mnt/${letter}/${rest}/drive-c.txt`,
      `/cygdrive/${letter}/${rest}/drive-d.txt`,
    );
  }
  return inputs;
}

/** read、edit、ls 用的输入：在每个工作目录下，预测的目标都不存在（不布置）。 */
export const MISSING_INPUTS = ["missing.txt", "~/missing.txt"] as const;

/** 只给 `write` 用的输入：目标和它的父目录都还不存在。 */
export const WRITE_NEW_INPUTS = ["fresh/new.txt", "~/fresh/new.txt"] as const;
