import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { PiInstall } from "./locate.js";

/**
 * `checkPiRules` 的结果。`mismatch`：pi 的规则与 hostkit 照搬的规则至少有一处不一致；
 * `unverifiable`：pi 的模块或工具工厂找不到、导出或返回值的形状变了、加载或执行出错，或比对用的
 * 子进程没有给出结果，无法比对。`details` 是给人看的说明，不要按内容做判断。
 */
export type PiRulesCheck = { ok: true } | { ok: false; reason: "mismatch" | "unverifiable"; details: string[] };

/** 子进程写回结果用的文件描述符（stdin、stdout、stderr 之后的第一条管道）。 */
export const PIRULES_RESULT_FD = 3;

/** 比对用的子进程最长运行时间。 */
export const PIRULES_TIMEOUT_MS = 60_000;

const childPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "pirules-child.js");
/**
 * 子进程的 Node 选项：子进程按 Node 自己的规则解析 pi 的包入口，要用 `import.meta.resolve` 的第二个参数
 * （从 pi 的 package.json 所在位置解析），Node 24 里它还需要这个选项。
 */
const CHILD_EXEC_ARGV = ["--experimental-import-meta-resolve"];
const MAX_STDERR_CHARS = 2_000;
/** 结果管道的内容上限，超过时认不出结果。正常的结果最多二十几条说明，远小于这个值。 */
const MAX_RESULT_BYTES = 1024 * 1024;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCheck(value: unknown): value is PiRulesCheck {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) return Object.keys(v).length === 1;
  return (
    v.ok === false &&
    (v.reason === "mismatch" || v.reason === "unverifiable") &&
    Array.isArray(v.details) &&
    v.details.length > 0 &&
    v.details.every((d) => typeof d === "string") &&
    Object.keys(v).length === 3
  );
}

/** 子进程给出的结果；`transient` 为 true 表示子进程本身出了问题（没有给出结果），不缓存。 */
type ChildResult = { check: PiRulesCheck; transient: boolean };

function unverifiable(detail: string): ChildResult {
  return { check: { ok: false, reason: "unverifiable", details: [detail] }, transient: true };
}

/**
 * 解析子进程从结果管道写回的内容：必须恰好是一行，以本次的一次性标记 `nonce` 加一个空格开头，
 * 后接 `PiRulesCheck` 的 JSON。其他内容都返回 undefined。
 */
export function parseChildResult(output: string, nonce: string): PiRulesCheck | undefined {
  const lines = output.split("\n");
  if (lines.length !== 2 || lines[1] !== "" || !lines[0]!.startsWith(`${nonce} `)) return undefined;
  try {
    const parsed: unknown = JSON.parse(lines[0]!.slice(nonce.length + 1));
    return isCheck(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 用 `process.execPath` 运行 `pirules-child.js` 比对 `install`，每次都是新的 Node 进程和模块缓存。子进程的
 * 工作目录是系统临时目录，不继承宿主的（宿主的工作目录可能是用户的项目）；子进程建好沙箱后再换到沙箱里。
 * 临时目录在这里按宿主的工作目录解析成绝对路径，既作子进程的工作目录，也作为参数交给子进程建沙箱：
 * TMPDIR 等是相对路径时，子进程若自己取 `tmpdir()`，会再相对已经换过的工作目录解析一次。
 * 一次性标记经 stdin 交给子进程，结果经文件描述符 `PIRULES_RESULT_FD` 的管道传回；子进程的 stdout
 * 丢弃。超时（随后强制终止子进程）、启动失败、退出码不为 0、结果管道的内容不是恰好一行带本次标记的
 * 结果时，返回 `unverifiable`。不会 reject。
 */
export function runPiRulesChild(install: PiInstall, timeoutMs = PIRULES_TIMEOUT_MS): Promise<ChildResult> {
  return new Promise((resolve) => {
    const nonce = randomBytes(16).toString("hex");
    let child: ChildProcess;
    try {
      const temp = path.resolve(tmpdir());
      child = spawn(process.execPath, [...CHILD_EXEC_ARGV, childPath, path.resolve(install.packageDir), install.version, String(timeoutMs), temp], {
        cwd: temp,
        stdio: ["pipe", "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve(unverifiable(`无法启动比对 pi 规则的子进程：${describe(error)}`));
      return;
    }
    let stderr = "";
    const result: Buffer[] = [];
    let resultBytes = 0;
    let settled = false;
    const finish = (value: ChildResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const withStderr = (text: string) => {
      const tail = stderr.trim().slice(-MAX_STDERR_CHARS);
      return tail ? `${text}；stderr：${tail}` : text;
    };
    // 超时后不等子进程的管道关闭：它的后代可能还持有这些管道。
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdin?.destroy();
      child.stderr?.destroy();
      (child.stdio[3] as Readable | null)?.destroy();
      finish(unverifiable(withStderr(`比对 pi 规则的子进程失败：超过 ${timeoutMs} 毫秒没有结束`)));
    }, timeoutMs);
    child.on("error", (error) => finish(unverifiable(withStderr(`比对 pi 规则的子进程失败：${describe(error)}`))));
    child.stdin!.on("error", () => {});
    child.stdin!.end(`${nonce}\n`);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS * 2);
    });
    const pipe = child.stdio[3] as Readable;
    pipe.on("data", (chunk: Buffer) => {
      resultBytes += chunk.length;
      if (resultBytes <= MAX_RESULT_BYTES) result.push(chunk);
    });
    pipe.on("error", () => {});
    child.on("close", (code, signal) => {
      if (code !== 0) {
        finish(unverifiable(withStderr(`比对 pi 规则的子进程失败：${signal ? `被信号 ${signal} 终止` : `退出码 ${code}`}`)));
        return;
      }
      const check = resultBytes <= MAX_RESULT_BYTES ? parseChildResult(Buffer.concat(result).toString("utf8"), nonce) : undefined;
      finish(check ? { check, transient: false } : unverifiable(withStderr("比对 pi 规则的子进程没有给出可识别的结果")));
    });
  });
}

const cache = new Map<string, Promise<PiRulesCheck>>();

/**
 * 当场比对这个 pi 的参数解析（含 1.7.0 起的 `--agent-dir` 预解析）、文件类内置工具的路径规则与
 * hostkit 照搬的实现是否一致：参数用 pi 的私有模块做差分，工具在沙箱目录里实际执行。比对在一个
 * 新的 Node 子进程（`process.execPath`）里进行，pi 的模块不加载进本进程；子进程在系统临时目录下建一个
 * 沙箱目录，工作目录、家目录、临时目录都换到沙箱里，结束前删除沙箱（开始时还删除以前的比对留下、超过
 * 1 小时、有归属标记证明是比对建的旧沙箱），不联网、不创建子进程或线程。
 *
 * 结果按 pi 包目录和版本缓存在本进程内；子进程本身失败（超时、启动失败、异常退出、输出认不出）
 * 得到的 `unverifiable` 不缓存，下次调用重新比对。不会 reject。只能发现差分向量覆盖到的差异。
 */
export function checkPiRules(install: PiInstall): Promise<PiRulesCheck> {
  const key = `${install.packageDir}\n${install.version}`;
  let result = cache.get(key);
  if (!result) {
    const pending = runPiRulesChild(install).then(({ check, transient }) => {
      if (transient && cache.get(key) === pending) cache.delete(key);
      return check;
    });
    result = pending;
    cache.set(key, result);
  }
  return result;
}
