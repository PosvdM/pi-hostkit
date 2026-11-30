import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PiInstall } from "./locate.js";
import { normalizeWindowsShellPath, resolveReadToolPath, resolveToolPath } from "./paths.js";
import { parsePiArgs } from "./piargs.js";
import {
  PI_ARGS_FIELDS,
  READ_PATH_VECTORS,
  WINDOWS_SHELL_PATH_VECTORS,
  argsVectors,
  toolPathCwds,
  toolPathInputs,
  usesAgentDir,
} from "./pirules-vectors.js";

/**
 * `checkPiRules` 的结果。`mismatch`：pi 的规则与 hostkit 照搬的规则至少有一处不一致；
 * `unverifiable`：pi 的私有模块找不到、导出或返回值的形状变了、加载出错，无法比对。
 * `details` 是给人看的说明，不要按内容做判断。
 */
export type PiRulesCheck = { ok: true } | { ok: false; reason: "mismatch" | "unverifiable"; details: string[] };

/** 比对用到的 pi 私有函数。 */
export interface PiRuleModules {
  parseArgs: (args: string[]) => unknown;
  /** pi 1.7.0 起才有；更早的版本没有 `--agent-dir` 预解析。 */
  applyAgentDirArg?: (args: string[]) => unknown;
  resolveToCwd: (input: string, cwd: string) => unknown;
  resolveReadPath: (input: string, cwd: string) => unknown;
  normalizeWindowsShellPath: (input: string) => unknown;
}

const MAX_DETAILS = 20;
/** 从这个版本起，pi 的 `main` 先用 `dist/cli/agent-dir-arg.js` 取走 `--agent-dir`。 */
const AGENT_DIR_SINCE = [1, 7, 0];

class Unverifiable extends Error {}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function agentDirRequired(version: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return true;
  const v = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) if (v[i] !== AGENT_DIR_SINCE[i]) return v[i]! > AGENT_DIR_SINCE[i]!;
  return true;
}

async function importPiModule(packageDir: string, relative: string): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(path.join(packageDir, ...relative.split("/"))).href)) as Record<string, unknown>;
}

function requireFunction<T>(module: Record<string, unknown>, name: string, relative: string): T {
  const fn = module[name];
  if (typeof fn !== "function") throw new Unverifiable(`${relative} 没有导出函数 ${name}`);
  return fn as T;
}

/**
 * 从 pi 包目录加载比对用的私有函数。模块找不到、加载出错或导出不是函数时抛 `Unverifiable`。
 * 版本早于 1.7.0 时 `dist/cli/agent-dir-arg.js` 可以没有；1.7.0 起（含解析不了的版本号）必须有。
 */
async function loadPiRuleModules(install: PiInstall): Promise<PiRuleModules> {
  const load = async (relative: string) => {
    try {
      return await importPiModule(install.packageDir, relative);
    } catch (error) {
      throw new Unverifiable(`无法加载 pi 的 ${relative}：${describe(error)}`);
    }
  };
  const argsJs = "dist/cli/args.js";
  const pathsJs = "dist/utils/paths.js";
  const toolsJs = "dist/core/tools/path-utils.js";
  const agentDirJs = "dist/cli/agent-dir-arg.js";
  const [args, paths, tools] = [await load(argsJs), await load(pathsJs), await load(toolsJs)];
  const modules: PiRuleModules = {
    parseArgs: requireFunction(args, "parseArgs", argsJs),
    resolveToCwd: requireFunction(tools, "resolveToCwd", toolsJs),
    resolveReadPath: requireFunction(tools, "resolveReadPath", toolsJs),
    normalizeWindowsShellPath: requireFunction(paths, "normalizeWindowsShellPath", pathsJs),
  };
  if (agentDirRequired(install.version)) {
    modules.applyAgentDirArg = requireFunction(await load(agentDirJs), "applyAgentDirArg", agentDirJs);
  }
  return modules;
}

/** 运行 `fn`，再撤销它对 `process.env` 的修改（pi 的 `applyAgentDirArg` 会设置 `PI_CODING_AGENT_DIR`）。 */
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

/** pi 解析 `args` 的结果：`applyAgentDirArg`（如有）后接 `parseArgs`。形状不对时抛 `Unverifiable`。 */
function piParse(pi: PiRuleModules, args: string[]): ParsedFields {
  let rest = args;
  let agentDir: unknown;
  if (pi.applyAgentDirArg) {
    const taken = withEnvRestored(() => pi.applyAgentDirArg!([...args])) as { kind?: unknown; args?: unknown; agentDir?: unknown } | null;
    if (taken?.kind === "error") return { exited: true, errors: true, fileArgs: 0, fields: {} };
    if (taken?.kind !== "ok" || !Array.isArray(taken.args)) throw new Unverifiable("applyAgentDirArg 的返回值形状不认识");
    rest = taken.args as string[];
    agentDir = taken.agentDir;
  }
  const parsed = pi.parseArgs([...rest]) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.diagnostics) || !Array.isArray(parsed.fileArgs)) {
    throw new Unverifiable("parseArgs 的返回值形状不认识");
  }
  const fields: Record<string, unknown> = {};
  for (const key of PI_ARGS_FIELDS) fields[key] = parsed[key];
  return {
    exited: false,
    errors: parsed.diagnostics.some((d) => (d as { type?: unknown } | null)?.type === "error"),
    fileArgs: parsed.fileArgs.length,
    agentDir,
    fields,
  };
}

/** 调用一侧的函数，把抛错也当作一种结果，便于两侧比较。 */
function outcome(fn: () => unknown): { value?: unknown; error?: string } {
  try {
    return { value: fn() };
  } catch (error) {
    return { error: describe(error) };
  }
}

function show(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function compareOutcome(label: string, mine: { value?: unknown; error?: string }, theirs: { value?: unknown; error?: string }, out: string[]): void {
  if (mine.error !== undefined || theirs.error !== undefined) {
    if ((mine.error === undefined) !== (theirs.error === undefined)) {
      out.push(`${label}：hostkit ${mine.error !== undefined ? `抛错（${mine.error}）` : show(mine.value)}，pi ${theirs.error !== undefined ? `抛错（${theirs.error}）` : show(theirs.value)}`);
    }
    return;
  }
  if (mine.value !== theirs.value) out.push(`${label}：hostkit ${show(mine.value)}，pi ${show(theirs.value)}`);
}

function compareArgs(pi: PiRuleModules, sessionFile: string, out: string[]): void {
  for (const args of argsVectors(sessionFile)) {
    if (!pi.applyAgentDirArg && usesAgentDir(args)) continue;
    const label = `参数 ${JSON.stringify(args)}`;
    const mine = parsePiArgs(args);
    let theirs: ParsedFields;
    try {
      theirs = piParse(pi, args);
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
    if (pi.applyAgentDirArg && mine.agentDir !== theirs.agentDir) {
      out.push(`${label}：agentDir 在 hostkit 为 ${show(mine.agentDir)}，pi 为 ${show(theirs.agentDir)}`);
    }
  }
}

async function comparePaths(pi: PiRuleModules, root: string, out: string[]): Promise<void> {
  for (const cwd of toolPathCwds(root)) {
    for (const input of toolPathInputs(root)) {
      compareOutcome(
        `工具路径 ${JSON.stringify(input)}（cwd ${cwd}）`,
        outcome(() => resolveToolPath(input, cwd)),
        outcome(() => pi.resolveToCwd(input, cwd)),
        out,
      );
    }
  }
  const dir = path.join(root, "read");
  await mkdir(dir, { recursive: true });
  for (const name of READ_PATH_VECTORS.files) await writeFile(path.join(dir, name), "x");
  for (const input of READ_PATH_VECTORS.inputs) {
    compareOutcome(`读文件路径 ${JSON.stringify(input)}`, outcome(() => resolveReadToolPath(input, dir)), outcome(() => pi.resolveReadPath(input, dir)), out);
  }
  for (const input of WINDOWS_SHELL_PATH_VECTORS) {
    compareOutcome(
      `Windows shell 路径 ${JSON.stringify(input)}`,
      outcome(() => normalizeWindowsShellPath(input)),
      outcome(() => pi.normalizeWindowsShellPath(input)),
      out,
    );
  }
}

/**
 * 用差分向量比对 `pi` 与 hostkit 的规则，返回不一致之处（空数组表示一致）。`root` 是一个
 * 可写的空目录，读文件路径的比对要在里面建文件。pi 的返回值形状不认识时抛 `Unverifiable`。
 */
export async function comparePiRules(pi: PiRuleModules, root: string): Promise<string[]> {
  const out: string[] = [];
  compareArgs(pi, path.join(root, "s", "a.jsonl"), out);
  await comparePaths(pi, root, out);
  return out;
}

async function runCheck(install: PiInstall): Promise<PiRulesCheck> {
  let pi: PiRuleModules;
  try {
    pi = await loadPiRuleModules(install);
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [describe(error)] };
  }
  let root: string;
  try {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "hostkit-pirules-")));
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [`无法创建比对用的临时目录：${describe(error)}`] };
  }
  try {
    const mismatches = await comparePiRules(pi, root);
    if (mismatches.length === 0) return { ok: true };
    const details = mismatches.slice(0, MAX_DETAILS);
    if (mismatches.length > MAX_DETAILS) details.push(`另有 ${mismatches.length - MAX_DETAILS} 处不一致`);
    return { ok: false, reason: "mismatch", details };
  } catch (error) {
    return { ok: false, reason: "unverifiable", details: [describe(error)] };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

const cache = new Map<string, Promise<PiRulesCheck>>();

/**
 * 当场比对这个 pi 的参数解析（含 1.7.0 起的 `--agent-dir` 预解析）和工具路径规则与 hostkit
 * 照搬的实现是否一致。会在本进程内加载 pi 的私有模块，并在系统临时目录下建、删几个文件。
 * 结果按 pi 包目录和版本缓存在本进程内。不会 reject：任何加载或比对过程中的错误都返回
 * `unverifiable`。只能发现差分向量覆盖到的差异。
 */
export function checkPiRules(install: PiInstall): Promise<PiRulesCheck> {
  const key = `${install.packageDir}\n${install.version}`;
  let result = cache.get(key);
  if (!result) {
    result = runCheck(install).catch((error): PiRulesCheck => ({ ok: false, reason: "unverifiable", details: [describe(error)] }));
    cache.set(key, result);
  }
  return result;
}
