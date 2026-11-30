import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PiInstall } from "./locate.js";

/**
 * `checkPiRules` 的结果。`mismatch`：pi 的规则与 hostkit 照搬的规则至少有一处不一致；
 * `unverifiable`：pi 的私有模块找不到、导出或返回值的形状变了、加载出错，或比对用的子进程
 * 没有给出结果，无法比对。`details` 是给人看的说明，不要按内容做判断。
 */
export type PiRulesCheck = { ok: true } | { ok: false; reason: "mismatch" | "unverifiable"; details: string[] };

/** 子进程 stdout 中结果行的前缀，后接 `PiRulesCheck` 的 JSON。 */
export const PIRULES_RESULT_PREFIX = "pi-hostkit-pirules-result ";

/** 比对用的子进程最长运行时间。 */
export const PIRULES_TIMEOUT_MS = 60_000;

const childPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "pirules-child.js");
const MAX_STDERR_CHARS = 2_000;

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
 * 用 `process.execPath` 运行 `pirules-child.js` 比对 `install`，每次都是新的 Node 进程和模块缓存。
 * 超时、启动失败、退出码不为 0、输出中没有可识别的结果行时，返回 `unverifiable`。不会 reject。
 */
export function runPiRulesChild(install: PiInstall, timeoutMs = PIRULES_TIMEOUT_MS): Promise<ChildResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        process.execPath,
        [childPath, install.packageDir, install.version],
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "utf8" },
        (error, stdout, stderr) => {
          const stderrTail = String(stderr).trim().slice(-MAX_STDERR_CHARS);
          if (error) {
            const reason = (error as { killed?: boolean }).killed ? `超过 ${timeoutMs} 毫秒没有结束` : describe(error);
            resolve(unverifiable(`比对 pi 规则的子进程失败：${reason}${stderrTail ? `；stderr：${stderrTail}` : ""}`));
            return;
          }
          const line = String(stdout)
            .split(/\r?\n/)
            .filter((l) => l.startsWith(PIRULES_RESULT_PREFIX))
            .at(-1);
          let parsed: unknown;
          try {
            parsed = line === undefined ? undefined : JSON.parse(line.slice(PIRULES_RESULT_PREFIX.length));
          } catch {
            parsed = undefined;
          }
          if (!isCheck(parsed)) {
            resolve(unverifiable(`比对 pi 规则的子进程没有给出可识别的结果${stderrTail ? `；stderr：${stderrTail}` : ""}`));
            return;
          }
          resolve({ check: parsed, transient: false });
        },
      );
    } catch (error) {
      resolve(unverifiable(`无法启动比对 pi 规则的子进程：${describe(error)}`));
    }
  });
}

const cache = new Map<string, Promise<PiRulesCheck>>();

/**
 * 当场比对这个 pi 的参数解析（含 1.7.0 起的 `--agent-dir` 预解析）、文件类内置工具的路径规则与
 * hostkit 照搬的实现是否一致。比对在一个新的 Node 子进程（`process.execPath`）里进行，pi 的模块
 * 不加载进本进程；子进程会在系统临时目录下建、删几个文件。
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
