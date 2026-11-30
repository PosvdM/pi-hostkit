// 比对子进程（src/pirules-child.ts）用：在沙箱目录里用 pi 包入口导出的工厂创建文件类内置工具，
// 按向量实际执行，核对它们访问的确实是 hostkit 的路径规则（src/paths.ts）预测的目标。
//
// read、write、edit、ls 用真实文件系统：预测的目标放一个内容唯一的文件（ls 为目录里一个唯一的
// 标记项），容易混淆的其他候选位置放内容不同的诱饵，执行后看读到、改到、列出的是谁。
// grep 和 find 平时要用外部程序 rg、fd，这里改为传自定义的 operations，核对工具交给文件操作的路径；
// grep 在解析路径之前一定要先找到 rg，沙箱的 agent 目录里放一个空的占位文件让它“找到”，
// 占位文件不会被执行（子进程里创建子进程会被拦下，见 installGuards）。

import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveReadToolPath, resolveToolPath } from "./paths.js";
import { behaviorSandbox, READ_PATH_VECTORS, toolBehaviorCwds, toolBehaviorInputs, WRITE_NEW_INPUTS } from "./pirules-vectors.js";

/** 无法核对：比对子进程把它转成 `unverifiable`。 */
export class Unverifiable extends Error {}

/** pi 包入口导出的、核对要用的工具工厂。 */
const FACTORIES = {
  read: "createReadTool",
  write: "createWriteTool",
  edit: "createEditTool",
  ls: "createLsTool",
  grep: "createGrepTool",
  find: "createFindTool",
} as const;
type ToolName = keyof typeof FACTORIES;
type Factory = (cwd: string, options?: unknown) => unknown;
type Tool = { execute: (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown) => unknown };

/** 每次执行工具的时限。整个比对另有子进程的总时限。 */
const EXECUTE_TIMEOUT_MS = 10_000;
/** 子进程里代理指向的地址：本机的 discard 端口，连不上。网络访问另由 installGuards 拦下。 */
const UNREACHABLE_PROXY = "http://127.0.0.1:9";
/** edit 要替换的行，每个文件里恰好一处。 */
const EDIT_LINE = "hostkit-pirules-edit-me";
const MARKER_PREFIX = "hostkit-marker-";
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 定宽的序号：标记和文件内容互相不会是前缀。 */
const serial = (n: number) => String(n).padStart(6, "0");

function show(value: string): string {
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// 联网和子进程的拦截

const blocked: string[] = [];

/**
 * 在加载 pi 的模块之前调用：此后子进程里的联网（TCP 和 IPC 连接、DNS、UDP）和创建子进程一律
 * 抛错，并记下尝试；`assertNothingBlocked` 发现有记录时为 `unverifiable`。Node 内置模块的 ESM
 * 具名导出经 `syncBuiltinESMExports` 同步，pi 的 `import { spawn } from "child_process"` 拿到的也是
 * 拦截后的函数。
 */
export function installGuards(): void {
  const refuse = (what: string): never => {
    blocked.push(what);
    throw new Error(`hostkit 比对 pi 规则期间不允许${what}`);
  };
  const cp = childProcess as unknown as Record<string, unknown>;
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    cp[name] = (command: unknown) => refuse(`创建子进程（${name} ${String(command)}）`);
  }
  net.Socket.prototype.connect = function connect(...args: unknown[]): never {
    const target = args[0];
    return refuse(`建立网络连接（${typeof target === "object" && target ? JSON.stringify(target) : String(target)}）`);
  } as typeof net.Socket.prototype.connect;
  const patchDns = (target: Record<string, unknown>, label: string) => {
    for (const name of Object.getOwnPropertyNames(target)) {
      if (/^(lookup|resolve|reverse)/.test(name) && typeof target[name] === "function") {
        target[name] = (host: unknown) => refuse(`查询 DNS（${label}${name} ${String(host)}）`);
      }
    }
  };
  patchDns(dns as unknown as Record<string, unknown>, "dns.");
  patchDns(dns.promises as unknown as Record<string, unknown>, "dns.promises.");
  patchDns(dns.Resolver.prototype as unknown as Record<string, unknown>, "Resolver#");
  patchDns(dns.promises.Resolver.prototype as unknown as Record<string, unknown>, "Resolver#");
  (dgram as unknown as Record<string, unknown>).createSocket = () => refuse("创建 UDP 套接字");
  syncBuiltinESMExports();
}

/** 有被拦下的联网或创建子进程的尝试时抛 `Unverifiable`。 */
export function assertNothingBlocked(): void {
  if (blocked.length) throw new Unverifiable(`比对期间 pi 尝试了不允许的操作：${blocked.slice(0, 3).join("；")}`);
}

// ---------------------------------------------------------------------------
// 沙箱

export type Sandbox = ReturnType<typeof behaviorSandbox> & { bin: string };

/**
 * 在空目录 `root`（真实路径）下建好沙箱的目录和 grep 用的占位 rg，再把本进程的 HOME、USERPROFILE、
 * PI_CODING_AGENT_DIR 指向沙箱，设 PI_OFFLINE=1，代理指向连不上的地址。要在加载 pi 的模块之前
 * 调用：pi 1.5.0 在模块加载时就取 agent 目录。
 */
export function enterSandbox(root: string): Sandbox {
  const box = { ...behaviorSandbox(root), bin: path.join(root, "agent", "bin") };
  for (const dir of [box.work, box.sub, box.read, box.home, box.bin]) mkdirSync(dir, { recursive: true });
  // 空文件，没有执行权限：pi 的 ensureTool 只看它存不存在；万一被执行也必定失败（且先被拦下）。
  writeFileSync(path.join(box.bin, process.platform === "win32" ? "rg.exe" : "rg"), "", { mode: 0o600 });
  applySandboxEnv(box);
  return box;
}

/** 把本进程的环境变量指向沙箱。工具核对之前再调用一次，撤销 pi 的模块在参数比对期间可能做的修改。 */
function applySandboxEnv(box: Sandbox): void {
  const env = process.env;
  env.HOME = box.home;
  env.USERPROFILE = box.home;
  env.PI_CODING_AGENT_DIR = box.agent;
  env.PI_OFFLINE = "1";
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) env[name] = UNREACHABLE_PROXY;
  delete env.NO_PROXY;
  delete env.no_proxy;
}

/** 比较路径用的键：Windows 和 macOS 的默认卷不区分大小写（macOS 也不区分 NFC 和 NFD）。 */
function key(p: string): string {
  const resolved = path.resolve(p);
  if (process.platform === "win32") return resolved.toLowerCase();
  if (process.platform === "darwin") return resolved.normalize("NFC").toLowerCase();
  return resolved;
}

/** `p` 严格在 `dir` 之下。 */
function inside(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

type Vector = { input: string; cwd: string };

/** 沙箱里布置好的文件（`files`：路径到内容）和目录（`markers`：目录到其中标记项的名字）。 */
interface Layout {
  files: Map<string, string>;
  markers: Map<string, string>;
}

/**
 * 输入 `input` 在工作目录 `cwd` 下容易混淆的其他解释：不去掉 `@`、去掉全部 `@`、不换 Unicode
 * 空格、不展开 `~` 或 `file:` URL 等，都按字面相对工作目录解析。
 */
function decoys(input: string, cwd: string): string[] {
  const base = resolveToolPath(".", cwd);
  const stripAt = (s: string) => (s.startsWith("@") ? s.slice(1) : s);
  const spaces = (s: string) => s.replace(UNICODE_SPACES, " ");
  const variants = new Set([input, stripAt(input), spaces(input), input.replace(/^@+/, ""), spaces(input.replace(/^@+/, ""))]);
  return [...variants].map((v) => path.resolve(base, v));
}

/** 沙箱里固定的目录，不能用作文件，也不能删除。 */
function structural(box: Sandbox): string[] {
  return [box.root, box.work, box.sub, box.read, box.home];
}

/**
 * 按 `vectors` 预测的目标和诱饵布置沙箱（先清空 `agent` 以外的内容）。`mode` 为 file 时它们都是文件，
 * 内容各不相同；为 dir 时都是目录，每个目录（包括固定目录）里放一个名字唯一的标记项。路径在沙箱外、
 * 在 agent 目录里，或者建不了（例如 Windows 上带冒号的诱饵），就不布置。
 */
function layout(box: Sandbox, vectors: Vector[], mode: "file" | "dir", run: string): Layout {
  for (const entry of readdirSync(box.root)) if (entry !== "agent") rmSync(path.join(box.root, entry), { recursive: true, force: true, maxRetries: 5 });
  for (const dir of structural(box)) mkdirSync(dir, { recursive: true });
  const fixed = new Set(structural(box).map(key));
  const wanted = new Map<string, string>();
  const want = (p: string) => {
    if (!inside(box.root, p) || key(p) === key(box.agent) || inside(box.agent, p) || fixed.has(key(p))) return;
    if (!wanted.has(key(p))) wanted.set(key(p), p);
  };
  for (const { input, cwd } of vectors) {
    want(resolveToolPath(input, cwd));
    for (const d of decoys(input, cwd)) want(d);
  }
  const result: Layout = { files: new Map(), markers: new Map() };
  let n = 0;
  if (mode === "file") {
    const all = [...wanted.values(), ...structural(box)];
    for (const p of wanted.values()) {
      // 另一个路径的祖先只能是目录。
      if (all.some((q) => inside(p, q))) continue;
      const content = `hostkit-pirules-${run}-${serial(n++)}\n${EDIT_LINE}\n`;
      try {
        mkdirSync(path.dirname(p), { recursive: true });
        writeFileSync(p, content);
        result.files.set(p, content);
      } catch {
        // 建不了的诱饵不布置。
      }
    }
    for (const name of READ_PATH_VECTORS.files) {
      const p = path.join(box.read, name);
      const content = `hostkit-pirules-${run}-${serial(n++)}\n${EDIT_LINE}\n`;
      writeFileSync(p, content);
      result.files.set(p, content);
    }
  } else {
    for (const p of wanted.values()) {
      try {
        mkdirSync(p, { recursive: true });
      } catch {
        // 同上。
      }
    }
    const mark = (dir: string) => {
      const subdirs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
      const name = `${MARKER_PREFIX}${run}-${serial(n++)}`;
      writeFileSync(path.join(dir, name), "");
      result.markers.set(dir, name);
      for (const sub of subdirs) if (key(sub) !== key(box.agent)) mark(sub);
    };
    mark(box.root);
  }
  return result;
}

/** 沙箱里 agent 目录以外的全部目录和文件，文件带大小和修改时间。 */
function snapshot(box: Sandbox): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const p = path.join(dir, entry);
      if (key(p) === key(box.agent)) continue;
      const stat = lstatSync(p, { bigint: true });
      if (stat.isDirectory()) {
        out.set(p, "dir");
        walk(p);
      } else {
        out.set(p, `${stat.size}:${stat.mtimeNs}`);
      }
    }
  };
  walk(box.root);
  return out;
}

/** 两次快照之间新增或改动的路径（删除的也算）。 */
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [p, v] of after) if (before.get(p) !== v) changed.push(p);
  for (const p of before.keys()) if (!after.has(p)) changed.push(p);
  return changed;
}

/** 把沙箱恢复到 `lay` 布置的样子：改动过的文件写回原内容，新增的删掉。 */
function restore(box: Sandbox, lay: Layout, changed: string[]): void {
  for (const p of changed) {
    const content = lay.files.get(p);
    if (content !== undefined) writeFileSync(p, content);
  }
  // 先删深的路径。
  for (const p of [...changed].sort((a, b) => b.length - a.length)) {
    if (!lay.files.has(p) && !structural(box).some((s) => key(s) === key(p))) rmSync(p, { recursive: true, force: true, maxRetries: 5 });
  }
}

// ---------------------------------------------------------------------------
// 工具

/** pi 包入口：package.json 的 `exports["."]`（取 node、import、default 条件）或 `main`。 */
async function packageEntry(packageDir: string): Promise<string> {
  let pkg: { exports?: unknown; main?: unknown };
  try {
    pkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8")) as typeof pkg;
  } catch (error) {
    throw new Unverifiable(`无法读取 pi 的 package.json：${describe(error)}`);
  }
  const pick = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(pick).find((v) => v !== undefined);
    if (value && typeof value === "object") {
      const v = value as Record<string, unknown>;
      for (const condition of ["node", "import", "default"]) if (condition in v) return pick(v[condition]);
    }
    return undefined;
  };
  const exports = pkg.exports;
  const dotted = exports && typeof exports === "object" && !Array.isArray(exports) && Object.keys(exports).some((k) => k.startsWith("."));
  const target = exports === undefined ? (typeof pkg.main === "string" ? pkg.main : "index.js") : pick(dotted ? (exports as Record<string, unknown>)["."] : exports);
  const file = target === undefined ? undefined : path.resolve(packageDir, target);
  if (!file || !inside(packageDir, file)) throw new Unverifiable("认不出 pi 的包入口（package.json 的 exports）");
  return file;
}

async function loadFactories(packageDir: string): Promise<Record<ToolName, Factory>> {
  const entry = await packageEntry(packageDir);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  } catch (error) {
    throw new Unverifiable(`无法加载 pi 的包入口：${describe(error)}`);
  }
  const out = {} as Record<ToolName, Factory>;
  for (const [tool, name] of Object.entries(FACTORIES) as [ToolName, string][]) {
    if (typeof mod[name] !== "function") throw new Unverifiable(`pi 的包入口没有导出函数 ${name}`);
    out[tool] = mod[name] as Factory;
  }
  return out;
}

function create(factories: Record<ToolName, Factory>, tool: ToolName, cwd: string, options?: unknown): Tool {
  let made: unknown;
  try {
    made = factories[tool](cwd, options);
  } catch (error) {
    throw new Unverifiable(`${FACTORIES[tool]} 抛错：${describe(error)}`);
  }
  if (!made || typeof (made as Tool).execute !== "function") throw new Unverifiable(`${FACTORIES[tool]} 返回的工具没有 execute 方法`);
  return made as Tool;
}

type Execution = { ok: true; value: unknown } | { ok: false; error: unknown };

async function execute(tool: Tool, name: ToolName, params: unknown): Promise<Execution> {
  let timer: NodeJS.Timeout | undefined;
  const controller = new AbortController();
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Unverifiable(`${name} 工具超过 ${EXECUTE_TIMEOUT_MS} 毫秒没有结束`));
    }, EXECUTE_TIMEOUT_MS);
  });
  try {
    return { ok: true, value: await Promise.race([Promise.resolve().then(() => tool.execute("hostkit-pirules", params, controller.signal)), timeout]) };
  } catch (error) {
    if (error instanceof Unverifiable) throw error;
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
    assertNothingBlocked();
  }
}

/** 工具返回的文字内容。形状不认识时抛 `Unverifiable`。 */
function text(name: ToolName, value: unknown): string {
  const content = (value as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) throw new Unverifiable(`${name} 工具的返回值形状不认识`);
  return content.map((c: { type?: unknown; text?: unknown }) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("\n");
}

/** 工具报的错是不是“找不到文件或目录”。 */
function notFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT" || /ENOENT|not found|no such file/i.test(describe(error));
}

function label(name: ToolName, { input, cwd }: Vector): string {
  return `${name} ${show(input)}（cwd ${cwd}）`;
}

/** 执行出错时的归类：找不到 hostkit 预测存在的目标为不一致，其余为无法核对。 */
function failed(name: ToolName, v: Vector, predicted: string, error: unknown, out: string[]): void {
  if (!notFound(error)) throw new Unverifiable(`${label(name, v)} 执行出错：${describe(error)}`);
  out.push(`${label(name, v)}：hostkit 预测为 ${predicted}，pi 找不到它（${describe(error)}）`);
}

/** 在 `text` 里找布置过的文件内容或标记项，返回对应的路径。 */
function whichOf(entries: Iterable<[string, string]>, output: string, token: (v: string) => string): string | undefined {
  for (const [p, v] of entries) if (v && output.includes(token(v))) return p;
  return undefined;
}

const firstLine = (content: string) => content.split("\n", 1)[0]!;

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

async function checkRead(factories: Record<ToolName, Factory>, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  for (const v of vectors) {
    const predicted = resolveReadToolPath(v.input, v.cwd);
    if (!isFile(predicted)) continue;
    const expected = firstLine(readFileSync(predicted, "utf8"));
    const result = await execute(create(factories, "read", v.cwd), "read", { path: v.input });
    if (!result.ok) {
      failed("read", v, predicted, result.error, out);
      continue;
    }
    const output = text("read", result.value);
    if (output.includes(expected)) continue;
    const other = whichOf(lay.files, output, firstLine);
    if (!other) throw new Unverifiable(`${label("read", v)} 的输出里认不出读到的是哪个文件`);
    out.push(`${label("read", v)}：hostkit 预测读 ${predicted}，pi 读到的是 ${other}`);
  }
}

async function checkLs(factories: Record<ToolName, Factory>, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  for (const v of vectors) {
    const predicted = resolveToolPath(v.input, v.cwd);
    if (!isDir(predicted)) continue;
    const expected = readdirSync(predicted).find((e) => e.startsWith(MARKER_PREFIX));
    if (!expected) continue;
    const result = await execute(create(factories, "ls", v.cwd), "ls", { path: v.input });
    if (!result.ok) {
      failed("ls", v, predicted, result.error, out);
      continue;
    }
    const output = text("ls", result.value);
    if (output.includes(expected)) continue;
    const other = whichOf(lay.markers, output, (m) => m);
    if (!other) throw new Unverifiable(`${label("ls", v)} 的输出里认不出列出的是哪个目录`);
    out.push(`${label("ls", v)}：hostkit 预测列出 ${predicted}，pi 列出的是 ${other}`);
  }
}

/**
 * 执行一次改动文件的工具（edit、write），核对只有 `predicted` 被改成了含 `marker` 的内容，
 * 新建的只有它和它的祖先目录。之后把沙箱恢复原样。
 */
async function checkMutation(
  name: ToolName,
  tool: Tool,
  params: unknown,
  v: Vector,
  predicted: string,
  marker: string,
  box: Sandbox,
  lay: Layout,
  out: string[],
): Promise<void> {
  const before = snapshot(box);
  const result = await execute(tool, name, params);
  const after = snapshot(box);
  const changed = changes(before, after);
  try {
    const files = changed.filter((p) => after.get(p) !== "dir");
    const expected = key(predicted);
    const extra = files.filter((p) => key(p) !== expected);
    const extraDirs = changed.filter((p) => after.get(p) === "dir" && !inside(p, predicted));
    if (!result.ok && files.length === 0) {
      failed(name, v, predicted, result.error, out);
      return;
    }
    if (extra.length || extraDirs.length) {
      out.push(`${label(name, v)}：hostkit 预测改动 ${predicted}，pi 改动的是 ${[...extra, ...extraDirs].join("、")}`);
      return;
    }
    if (!result.ok) throw new Unverifiable(`${label(name, v)} 执行出错：${describe(result.error)}`);
    if (files.length !== 1 || !readFileSync(predicted, "utf8").includes(marker)) {
      throw new Unverifiable(`${label(name, v)} 执行后 ${predicted} 的内容不是预期的结果`);
    }
  } finally {
    restore(box, lay, changed);
  }
}

async function checkEdit(factories: Record<ToolName, Factory>, box: Sandbox, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  let n = 0;
  for (const v of vectors) {
    const predicted = resolveToolPath(v.input, v.cwd);
    if (!isFile(predicted)) continue;
    const marker = `hostkit-pirules-edited-${serial(n++)}`;
    const params = { path: v.input, edits: [{ oldText: EDIT_LINE, newText: marker }] };
    await checkMutation("edit", create(factories, "edit", v.cwd), params, v, predicted, marker, box, lay, out);
  }
}

async function checkWrite(factories: Record<ToolName, Factory>, box: Sandbox, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  let n = 0;
  for (const v of vectors) {
    const predicted = resolveToolPath(v.input, v.cwd);
    if (isDir(predicted)) continue;
    // 比原内容长，改动一定改变文件大小。
    const marker = `hostkit-pirules-written-${serial(n++)}-${"x".repeat(64)}`;
    await checkMutation("write", create(factories, "write", v.cwd), { path: v.input, content: marker }, v, predicted, marker, box, lay, out);
  }
}

/**
 * grep、find：用自定义 operations 记下工具交给文件操作的路径。grep 的 isDirectory 记下路径后抛错，
 * 执行到此为止；find 的 exists 返回 true、glob 返回空列表。工具没有经过 operations、经过的次数
 * 不对或拿到的路径不止一个，都无法核对。
 */
async function checkSearch(factories: Record<ToolName, Factory>, vectors: Vector[], out: string[]): Promise<void> {
  for (const v of vectors) {
    const predicted = resolveToolPath(v.input, v.cwd);
    const grepCalls: string[] = [];
    const stop = new Error("hostkit-pirules-stop");
    const grep = create(factories, "grep", v.cwd, {
      operations: {
        isDirectory: (p: unknown) => {
          grepCalls.push(`isDirectory ${String(p)}`);
          throw stop;
        },
        readFile: (p: unknown) => {
          grepCalls.push(`readFile ${String(p)}`);
          throw stop;
        },
      },
    });
    const grepResult = await execute(grep, "grep", { pattern: "hostkit", path: v.input });
    if (grepResult.ok) throw new Unverifiable(`${label("grep", v)} 没有经过 operations.isDirectory 就结束了`);
    if (grepCalls.length !== 1 || !grepCalls[0]!.startsWith("isDirectory ")) {
      throw new Unverifiable(`${label("grep", v)} 经过 operations 的情况不认识：${grepCalls.length ? grepCalls.join("；") : "没有经过"}（${describe(grepResult.error)}）`);
    }
    const grepPath = grepCalls[0]!.slice("isDirectory ".length);
    if (grepPath !== predicted) out.push(`${label("grep", v)}：hostkit 预测为 ${predicted}，pi 交给文件操作的是 ${grepPath}`);

    const findCalls: [string, unknown][] = [];
    const find = create(factories, "find", v.cwd, {
      operations: {
        exists: (p: unknown) => {
          findCalls.push(["exists", p]);
          return true;
        },
        glob: (_pattern: unknown, p: unknown) => {
          findCalls.push(["glob", p]);
          return [];
        },
      },
    });
    const findResult = await execute(find, "find", { pattern: "*.hostkit", path: v.input });
    const paths = new Set(findCalls.map(([, p]) => p));
    if (!findResult.ok || findCalls.length !== 2 || findCalls[0]![0] !== "exists" || findCalls[1]![0] !== "glob" || paths.size !== 1) {
      const why = findResult.ok ? "" : `（${describe(findResult.error)}）`;
      throw new Unverifiable(`${label("find", v)} 经过 operations 的情况不认识：${findCalls.map(([op, p]) => `${op} ${String(p)}`).join("；") || "没有经过"}${why}`);
    }
    const findPath = String(findCalls[0]![1]);
    if (findPath !== predicted) out.push(`${label("find", v)}：hostkit 预测为 ${predicted}，pi 交给文件操作的是 ${findPath}`);
  }
}

/**
 * 在沙箱 `box`（已由 `enterSandbox` 建好）里核对 `packageDir` 处 pi 的文件类内置工具。不一致写进 `out`；
 * 无法核对时抛 `Unverifiable`。write 放在最后，只在前面全部一致时才执行：工具改了取家目录或解析路径
 * 的方式时，先由不改动文件的核对发现，免得 write 写到沙箱外面。
 */
export async function checkTools(packageDir: string, box: Sandbox, out: string[]): Promise<void> {
  applySandboxEnv(box);
  const factories = await loadFactories(packageDir);
  assertNothingBlocked();
  const cwds = toolBehaviorCwds(box.root);
  const inputs = toolBehaviorInputs(box.root);
  const vectors = cwds.flatMap((cwd) => inputs.map((input) => ({ input, cwd })));
  const readVectors = READ_PATH_VECTORS.inputs.map((input) => ({ input, cwd: box.read }));
  const run = Math.random().toString(36).slice(2, 10);

  const files = layout(box, vectors, "file", run);
  await checkRead(factories, files, [...vectors, ...readVectors], out);
  await checkEdit(factories, box, files, vectors, out);
  await checkSearch(factories, vectors, out);
  const dirs = layout(box, vectors, "dir", run);
  await checkLs(factories, dirs, vectors, out);
  if (out.length) return;

  const writeVectors = [...vectors, ...readVectors, ...cwds.flatMap((cwd) => WRITE_NEW_INPUTS.map((input) => ({ input, cwd })))];
  const files2 = layout(box, vectors, "file", run);
  await checkWrite(factories, box, files2, writeVectors, out);
}
