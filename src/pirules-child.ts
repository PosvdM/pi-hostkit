// checkPiRules（src/pirules.ts）拉起的子进程：在一个干净的 Node 进程里比对所装 pi 与 hostkit 的规则，
// 然后退出。参数解析用 pi 的私有模块做差分；文件类内置工具的路径规则在沙箱里实际执行工具核对
// （src/pirules-tools.ts）。
// 用法：node --experimental-import-meta-resolve pirules-child.js <pi 包目录> <pi 版本> <超时毫秒数> <临时目录>
// <临时目录> 是父进程解析好的系统临时目录的绝对路径，沙箱建在它下面。
//
// 结果的回传：父进程把一次性标记写进 stdin 后关闭 stdin。子进程在加载 pi 的模块之前读出标记，
// 比对完把 `<标记> <PiRulesCheck 的 JSON>` 一行写到文件描述符 PIRULES_RESULT_FD（一条单独的管道，
// 不用 stdout），父进程只认恰好一行、以本次标记开头的结果。pi 的模块写 stdout 不影响结果；
// 它们读不到已经消费掉的 stdin，也就无法冒充结果。
//
// 放在子进程里，是因为 pi 的模块在加载时会改动宿主进程的全局状态（例如经 Undici 替换全局 HTTP
// dispatcher），比对时要改 `process.env` 和工作目录（指向沙箱，`applyAgentDirArg` 也会写 `process.env`），
// 还要拦下联网和创建子进程；而且 Node 按文件 URL 缓存模块，pi 在同一目录原地升级后，同一进程
// 再加载拿到的仍是旧模块。

import { writeSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parsePiArgs, type PiArgRules } from "./piargs.js";
import { PIRULES_RESULT_FD, type PiRulesCheck } from "./pirules.js";
import { checkTools, enterSandbox, installGuards, leaveSandbox, Unverifiable } from "./pirules-tools.js";
import { behaviorSandbox, PI_ARGS_FIELDS, argsVectors } from "./pirules-vectors.js";

/** 参数比对用到的 pi 私有函数。 */
interface PiArgModules {
  parseArgs: (args: string[]) => unknown;
  /** pi 1.7.0 起才有；更早的版本没有 `--agent-dir` 预解析。 */
  applyAgentDirArg?: (args: string[]) => unknown;
}

const MAX_DETAILS = 20;
/** 沙箱目录名的前缀；`mkdtemp` 在其后加 6 个字母或数字。 */
const SANDBOX_PREFIX = "hostkit-pirules-sandbox-";
const SANDBOX_NAME = /^hostkit-pirules-sandbox-[A-Za-z0-9]{6}$/;
/** 归属标记的内容上限。 */
const MAX_MARK_BYTES = 4096;
/** 修改时间早于这么久的沙箱视为遗留。一次比对最长 60 秒，期间沙箱根目录的内容一直在变。 */
const STALE_SANDBOX_MS = 60 * 60 * 1000;
/** 从这个版本起，pi 的 `main` 先用 `dist/cli/agent-dir-arg.js` 取走 `--agent-dir`。 */
const AGENT_DIR_SINCE = [1, 7, 0];

const ARGS_JS = "dist/cli/args.js";
const AGENT_DIR_JS = "dist/cli/agent-dir-arg.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 版本号解析不了时按 1.7.0 起的规则处理，并要求有 `agent-dir-arg.js`。 */
function argRulesFor(version: string): PiArgRules {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return "1.7";
  const v = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== AGENT_DIR_SINCE[i]) return v[i]! > AGENT_DIR_SINCE[i]! ? "1.7" : "1.5";
  return "1.7";
}

async function load(packageDir: string, relative: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(path.join(packageDir, ...relative.split("/"))).href)) as Record<string, unknown>;
  } catch (error) {
    throw new Unverifiable(`无法加载 pi 的 ${relative}：${describe(error)}`);
  }
}

function requireFunction<T>(module: Record<string, unknown>, name: string, relative: string): T {
  const fn = module[name];
  if (typeof fn !== "function") throw new Unverifiable(`${relative} 没有导出函数 ${name}`);
  return fn as T;
}

/**
 * 从 pi 包目录加载参数比对用的私有函数。模块找不到、加载出错或导出不是函数时抛 `Unverifiable`。
 * 按 `"1.5"` 规则比对时（版本早于 1.7.0）不加载 `dist/cli/agent-dir-arg.js`。
 */
async function loadPiArgModules(packageDir: string, rules: PiArgRules): Promise<PiArgModules> {
  const modules: PiArgModules = { parseArgs: requireFunction(await load(packageDir, ARGS_JS), "parseArgs", ARGS_JS) };
  if (rules === "1.7") {
    modules.applyAgentDirArg = requireFunction(await load(packageDir, AGENT_DIR_JS), "applyAgentDirArg", AGENT_DIR_JS);
  }
  return modules;
}

/**
 * 运行 `fn`，再撤销它对 `process.env` 的修改（pi 的 `applyAgentDirArg` 会设置 `PI_CODING_AGENT_DIR`），免得影响
 * 后面的向量和沙箱里的工具核对。
 */
function withEnvRestored<T>(fn: () => T): T {
  const before = { ...process.env };
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    for (const [key, value] of Object.entries(before)) if (process.env[key] !== value) process.env[key] = value;
  }
}

type ParsedFields = { exited: boolean; errors: boolean; fileArgs: number; agentDir?: unknown; fields: Record<string, unknown> };

/** pi 的诊断只有 `{ type: "error" | "warning", message: string }` 两种；认不出的形状无法判断有没有错误。 */
function hasErrorDiagnostic(diagnostics: unknown[]): boolean {
  let error = false;
  for (const d of diagnostics) {
    const { type, message } = (d ?? {}) as { type?: unknown; message?: unknown };
    if (typeof d !== "object" || d === null || (type !== "error" && type !== "warning") || typeof message !== "string") {
      throw new Unverifiable(`parseArgs 的诊断形状不认识：${JSON.stringify(d) ?? String(d)}`);
    }
    if (type === "error") error = true;
  }
  return error;
}

/** pi 解析 `args` 的结果：`applyAgentDirArg`（如有）后接 `parseArgs`。形状不对时抛 `Unverifiable`。 */
function piParse(pi: PiArgModules, args: string[]): ParsedFields {
  let rest = args;
  let agentDir: unknown;
  if (pi.applyAgentDirArg) {
    const taken = pi.applyAgentDirArg([...args]) as { kind?: unknown; args?: unknown; agentDir?: unknown; message?: unknown } | null;
    if (taken?.kind === "error" && typeof taken.message === "string") return { exited: true, errors: true, fileArgs: 0, fields: {} };
    if (taken?.kind !== "ok" || !Array.isArray(taken.args) || !taken.args.every((a) => typeof a === "string")) {
      throw new Unverifiable("applyAgentDirArg 的返回值形状不认识");
    }
    rest = taken.args as string[];
    agentDir = taken.agentDir;
  }
  const parsed = pi.parseArgs([...rest]) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.diagnostics) || !Array.isArray(parsed.fileArgs)) {
    throw new Unverifiable("parseArgs 的返回值形状不认识");
  }
  const fields: Record<string, unknown> = {};
  for (const key of PI_ARGS_FIELDS) fields[key] = parsed[key];
  return { exited: false, errors: hasErrorDiagnostic(parsed.diagnostics), fileArgs: parsed.fileArgs.length, agentDir, fields };
}

function show(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function compareArgs(pi: PiArgModules, rules: PiArgRules, sessionFile: string, out: string[]): void {
  for (const args of argsVectors(sessionFile)) {
    const label = `参数 ${JSON.stringify(args)}`;
    const mine = parsePiArgs(args, rules);
    let theirs: ParsedFields;
    try {
      theirs = withEnvRestored(() => piParse(pi, args));
    } catch (error) {
      if (error instanceof Unverifiable) throw error;
      out.push(`${label}：pi 解析时抛错（${describe(error)}）`);
      continue;
    }
    if ((mine.errors.length > 0) !== theirs.errors) {
      out.push(`${label}：hostkit ${mine.errors.length ? "判为出错" : "判为没有错误"}，pi ${theirs.errors ? "判为出错" : "判为没有错误"}`);
    }
    if (theirs.exited) continue;
    for (const key of PI_ARGS_FIELDS) {
      if (mine[key] !== theirs.fields[key]) out.push(`${label}：${key} 在 hostkit 为 ${show(mine[key])}，pi 为 ${show(theirs.fields[key])}`);
    }
    if (mine.fileArgs !== theirs.fileArgs) out.push(`${label}：@file 参数 hostkit ${mine.fileArgs} 个，pi ${theirs.fileArgs} 个`);
    if (rules === "1.7" && mine.agentDir !== theirs.agentDir) {
      out.push(`${label}：agentDir 在 hostkit 为 ${show(mine.agentDir)}，pi 为 ${show(theirs.agentDir)}`);
    }
  }
}

/** 沙箱根目录 `root`（真实路径）里归属标记的内容：写明是比对建的，以及沙箱自己的路径。 */
function sandboxMark(root: string): string {
  return JSON.stringify({ owner: "pi-hostkit checkPiRules", root });
}

/**
 * `p` 是不是比对建的沙箱：根目录里的归属标记是普通文件（不是链接），POSIX 上属于当前用户，内容与
 * 按 `p` 的真实路径写出的标记完全相同。标记是建沙箱后第一件事写下的，其他目录不会恰好有它。
 */
async function provenSandbox(p: string): Promise<boolean> {
  const mark = behaviorSandbox(p).mark;
  const stat = await lstat(mark);
  if (!stat.isFile() || stat.size > MAX_MARK_BYTES) return false;
  if (process.getuid && stat.uid !== process.getuid()) return false;
  return (await readFile(mark, "utf8")) === sandboxMark(await realpath(p));
}

/**
 * 删除 `dir` 里以前的比对留下的沙箱（比对子进程超时被强制结束时来不及删）：只删名字符合
 * `SANDBOX_NAME`、本身是目录（不是链接）、修改时间超过 `STALE_SANDBOX_MS`、有归属标记证明是比对建的
 * （`provenSandbox`），POSIX 上还要属于当前用户的。尽力而为，出错的跳过，不影响比对。
 */
async function removeStaleSandboxes(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!SANDBOX_NAME.test(name)) continue;
    const p = path.join(dir, name);
    try {
      const stat = await lstat(p);
      if (!stat.isDirectory() || now - stat.mtimeMs < STALE_SANDBOX_MS) continue;
      if (process.getuid && stat.uid !== process.getuid()) continue;
      if (!(await provenSandbox(p))) continue;
      await rm(p, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      // 删不掉的留到下次。
    }
  }
}

/** 在本进程内比对 `packageDir` 处的 pi（版本为 `version`），沙箱建在临时目录 `temp` 下，结束前删除。不会 reject。 */
async function runCheck(packageDir: string, version: string, temp: string): Promise<PiRulesCheck> {
  await removeStaleSandboxes(temp);
  let root: string;
  try {
    root = await realpath(await mkdtemp(path.join(temp, SANDBOX_PREFIX)));
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [`无法创建比对用的临时目录：${describe(error)}`] };
  }
  // 建好后第一件事写归属标记；以后的比对凭它确认这个目录是比对建的，才会在它遗留时删除。
  try {
    await writeFile(behaviorSandbox(root).mark, sandboxMark(root), { flag: "wx" });
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    return { ok: false, reason: "unverifiable", details: [`无法在比对用的临时目录里写归属标记：${describe(error)}`] };
  }
  let result: PiRulesCheck;
  try {
    // 先进入沙箱（工作目录、家目录、临时目录等都换到沙箱里），拦下联网和创建子进程，再加载 pi 的任何模块。
    const box = enterSandbox(root);
    installGuards();
    const rules = argRulesFor(version);
    const out: string[] = [];
    compareArgs(await loadPiArgModules(packageDir, rules), rules, path.join(root, "s", "a.jsonl"), out);
    await checkTools(packageDir, box, out);
    if (out.length === 0) {
      result = { ok: true };
    } else {
      const details = out.slice(0, MAX_DETAILS);
      if (out.length > MAX_DETAILS) details.push(`另有 ${out.length - MAX_DETAILS} 处不一致`);
      result = { ok: false, reason: "mismatch", details };
    }
  } catch (error) {
    result = { ok: false, reason: "unverifiable", details: [describe(error)] };
  }
  try {
    // 先离开沙箱：本进程的工作目录在沙箱里，Windows 上删不掉。
    leaveSandbox(path.dirname(root));
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    // 清理失败不改变结果。`{ ok: true }` 没有 details，只能写到 stderr（宿主丢弃）。
    const note = `比对用的临时目录 ${root} 没有删掉：${describe(error)}`;
    if (result.ok) console.error(note);
    else result.details.push(note);
  }
  return result;
}

/** 读完 stdin（父进程写入的一次性标记）。必须在加载 pi 的模块之前完成。 */
async function readNonce(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

const nonce = await readNonce();
const [packageArg, version, timeout, temp] = process.argv.slice(2);
// 进入沙箱后工作目录会变，先换成绝对路径。
const packageDir = packageArg === undefined ? undefined : path.resolve(packageArg);
const timeoutMs = Number(timeout);
if (!nonce || packageDir === undefined || version === undefined || !(timeoutMs > 0) || temp === undefined || !path.isAbsolute(temp)) {
  console.error("用法：pirules-child.js <pi 包目录> <pi 版本> <超时毫秒数> <临时目录的绝对路径>，stdin 为一次性标记");
  process.exit(2);
}
// 父进程被强制结束后不会再来终止本进程：比对卡在异步操作上时自己退出。卡在同步死循环里时
// 这个定时器不会触发，见 docs/design.md 的“pi 版本”。
setTimeout(() => process.exit(3), timeoutMs).unref();
const result = await runCheck(packageDir, version, temp).catch((error): PiRulesCheck => ({ ok: false, reason: "unverifiable", details: [describe(error)] }));
writeSync(PIRULES_RESULT_FD, `${nonce} ${JSON.stringify(result)}\n`);
// pi 的模块可能留下定时器或句柄，写完结果就退出，不等事件循环清空。
process.exit(0);
