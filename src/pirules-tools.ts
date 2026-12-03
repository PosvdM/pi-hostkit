// 比对子进程（src/pirules-child.ts）用：在沙箱目录里用 pi 包入口导出的工厂创建文件类内置工具，
// 按向量实际执行，核对它们访问的确实是 hostkit 的路径规则（src/paths.ts）预测的目标。
//
// read、write、edit、ls 用真实文件系统：预测的目标放一个内容唯一的文件（ls 为目录里一个唯一的
// 标记项），容易混淆的其他候选位置放内容不同的诱饵，执行后看读到、改到、列出的是谁；预测的目标
// 不存在或类型不对时，工具应当报相应的错，不能改去访问别的文件。
// grep 和 find 平时要用外部程序 rg、fd，这里改为传自定义的 operations，核对工具交给文件操作的路径；
// grep 在解析路径之前一定要先找到 rg，沙箱的 agent 目录里放一个空的占位文件让它“找到”，
// 占位文件不会被执行（子进程里创建子进程会被拦下，见 installGuards）。

import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import workerThreads from "node:worker_threads";
import { resolveReadToolPath, resolveToolPath } from "./paths.js";
import { behaviorSandbox, MISSING_INPUTS, READ_PATH_VECTORS, toolBehaviorCwds, toolBehaviorInputs, WRITE_NEW_INPUTS } from "./pirules-vectors.js";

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

/** 拦截之前取得的 `process.chdir`：拦截之后只有比对自己能改变工作目录。 */
const chdir = process.chdir.bind(process);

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
 * `process.binding` 放行的内部模块：都不能联网、创建子进程或打开调试端口。其余的（`tcp_wrap`、
 * `spawn_sync`、`process_wrap` 等，以及 Node 以后新增的）一律拦下。
 */
const HARMLESS_BINDINGS = new Set([
  "async_wrap",
  "buffer",
  "config",
  "constants",
  "contextify",
  "crypto",
  "fs",
  "fs_event_wrap",
  "http_parser",
  "icu",
  "natives",
  "os",
  "signal_wrap",
  "tty_wrap",
  "url",
  "util",
  "uv",
  "v8",
  "zlib",
]);

function target(value: unknown): string {
  return typeof value === "object" && value ? JSON.stringify(value) : String(value);
}

/**
 * 在加载 pi 的模块之前调用：此后子进程里的联网（TCP 和 IPC 的连接与监听、DNS、UDP、调试端口）、
 * 创建子进程、创建 Worker 线程、加载原生模块、经 `process.binding` 取得相关的内部模块、用
 * `process.execve` 替换进程、改变工作目录，一律抛错并记下尝试；`assertNothingBlocked` 发现有记录时
 * 为 `unverifiable`。Node 内置模块的 ESM 具名导出经 `syncBuiltinESMExports` 同步，pi 的
 * `import { spawn } from "child_process"` 拿到的也是拦截后的函数。Worker 线程有自己的一份内置模块，
 * 主线程的替换管不到它，所以不许创建。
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
  // spawn、exec、execFile、fork 和 cluster.fork 最终都经过它；直接 `new ChildProcess().spawn()` 的也拦下。
  (childProcess.ChildProcess.prototype as unknown as Record<string, unknown>).spawn = function spawn(options: unknown): never {
    return refuse(`创建子进程（ChildProcess#spawn ${target((options as { file?: unknown } | null)?.file)}）`);
  };
  (workerThreads as unknown as Record<string, unknown>).Worker = function Worker(): never {
    return refuse("创建 Worker 线程");
  };
  const proc = process as unknown as Record<string, unknown>;
  const binding = (proc.binding as (name: string) => unknown).bind(process);
  proc.binding = (name: unknown) =>
    HARMLESS_BINDINGS.has(String(name)) ? binding(String(name)) : refuse(`取得内部模块（process.binding ${String(name)}）`);
  proc.dlopen = (_module: unknown, filename: unknown) => refuse(`加载原生模块（${String(filename)}）`);
  if (typeof proc.execve === "function") proc.execve = (file: unknown) => refuse(`替换进程（process.execve ${String(file)}）`);
  proc.chdir = (dir: unknown) => refuse(`改变工作目录（${String(dir)}）`);
  net.Socket.prototype.connect = function connect(...args: unknown[]): never {
    return refuse(`建立网络连接（${target(args[0])}）`);
  } as typeof net.Socket.prototype.connect;
  net.Server.prototype.listen = function listen(...args: unknown[]): never {
    return refuse(`监听网络端口或管道（${target(args[0])}）`);
  } as typeof net.Server.prototype.listen;
  const patchDns = (object: Record<string, unknown>, label: string) => {
    for (const name of Object.getOwnPropertyNames(object)) {
      if (/^(lookup|resolve|reverse)/.test(name) && typeof object[name] === "function") {
        object[name] = (host: unknown) => refuse(`查询 DNS（${label}${name} ${String(host)}）`);
      }
    }
  };
  patchDns(dns as unknown as Record<string, unknown>, "dns.");
  patchDns(dns.promises as unknown as Record<string, unknown>, "dns.promises.");
  patchDns(dns.Resolver.prototype as unknown as Record<string, unknown>, "Resolver#");
  patchDns(dns.promises.Resolver.prototype as unknown as Record<string, unknown>, "Resolver#");
  (dgram as unknown as Record<string, unknown>).createSocket = () => refuse("创建 UDP 套接字");
  // 直接 `new dgram.Socket()` 的，在绑定、连接、发送时拦下。
  const udp = dgram.Socket.prototype as unknown as Record<string, unknown>;
  for (const name of ["bind", "connect", "send"]) udp[name] = () => refuse(`使用 UDP 套接字（${name}）`);
  // 不带调试器构建的 Node 没有这个模块，pi 也就用不了它。
  let inspector: Record<string, unknown> | undefined;
  try {
    inspector = process.getBuiltinModule("node:inspector") as unknown as Record<string, unknown>;
  } catch {
    inspector = undefined;
  }
  if (inspector) inspector.open = (port: unknown) => refuse(`打开调试端口（inspector.open ${String(port)}）`);
  syncBuiltinESMExports();
}

/** 有被拦下的尝试时抛 `Unverifiable`。 */
export function assertNothingBlocked(): void {
  if (blocked.length) throw new Unverifiable(`比对期间 pi 尝试了不允许的操作：${blocked.slice(0, 3).join("；")}`);
}

// ---------------------------------------------------------------------------
// 沙箱

export type Sandbox = ReturnType<typeof behaviorSandbox> & { bin: string };

/**
 * 在 `root`（真实路径，已有归属标记）下建好沙箱的目录和 grep 用的占位 rg，再把本进程的工作目录、
 * 家目录、临时目录、agent 目录等指向沙箱（见 `applySandbox`）。要在加载 pi 的模块之前调用：pi 1.5.0
 * 在模块加载时就取 agent 目录。
 */
export function enterSandbox(root: string): Sandbox {
  const box = { ...behaviorSandbox(root), bin: path.join(root, "agent", "bin") };
  for (const dir of [box.work, box.sub, box.read, box.home, box.bin, box.proc, box.tmp]) mkdirSync(dir, { recursive: true });
  // 空文件，没有执行权限：pi 的 ensureTool 只看它存不存在；万一被执行也必定失败（且先被拦下）。
  writeFileSync(path.join(box.bin, process.platform === "win32" ? "rg.exe" : "rg"), "", { mode: 0o600 });
  applySandbox(box);
  return box;
}

/** 离开沙箱（把工作目录换成 `dir`），之后才能删除它：Windows 上删不掉某个进程的工作目录。 */
export function leaveSandbox(dir: string): void {
  chdir(dir);
}

/**
 * 把本进程的工作目录和环境变量指向沙箱：工作目录为 `proc`（不是任何工具的工作目录）；HOME、
 * USERPROFILE 为 `home`；TMPDIR、TEMP、TMP、XDG_RUNTIME_DIR 为 `tmp`；APPDATA、LOCALAPPDATA 和
 * XDG_CONFIG_HOME 等用户数据目录在 `home` 里；PI_CODING_AGENT_DIR 为 `agent`，删掉
 * PI_CODING_AGENT_SESSION_DIR；PI_OFFLINE=1，代理指向连不上的地址。工具核对之前再调用一次，
 * 撤销 pi 的模块在参数比对期间可能做的修改。
 */
function applySandbox(box: Sandbox): void {
  const env = process.env;
  env.HOME = box.home;
  env.USERPROFILE = box.home;
  for (const name of ["TMPDIR", "TEMP", "TMP", "XDG_RUNTIME_DIR"]) env[name] = box.tmp;
  env.APPDATA = path.join(box.home, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(box.home, "AppData", "Local");
  env.XDG_CONFIG_HOME = path.join(box.home, ".config");
  env.XDG_CACHE_HOME = path.join(box.home, ".cache");
  env.XDG_DATA_HOME = path.join(box.home, ".local", "share");
  env.XDG_STATE_HOME = path.join(box.home, ".local", "state");
  env.PI_CODING_AGENT_DIR = box.agent;
  delete env.PI_CODING_AGENT_SESSION_DIR;
  env.PI_OFFLINE = "1";
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) env[name] = UNREACHABLE_PROXY;
  delete env.NO_PROXY;
  delete env.no_proxy;
  chdir(box.proc);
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
  return [box.root, box.work, box.sub, box.read, box.home, box.proc, box.tmp];
}

/**
 * 按 `vectors` 预测的目标和诱饵布置沙箱：先清空 agent 目录、归属标记以外的内容（进程的工作目录
 * `proc` 删不掉，只清空它里面），再布置。`mode` 为 file 时它们都是文件，内容各不相同；为 dir 时都是
 * 目录，每个目录（包括固定目录）里放一个名字唯一的标记项。路径在沙箱外、在 agent 目录里，或者建不了
 * （例如 Windows 上带冒号的诱饵），就不布置。
 */
function layout(box: Sandbox, vectors: Vector[], mode: "file" | "dir", run: string): Layout {
  for (const entry of readdirSync(box.root)) {
    const p = path.join(box.root, entry);
    if (key(p) === key(box.agent) || key(p) === key(box.mark)) continue;
    if (key(p) === key(box.proc)) {
      for (const inner of readdirSync(p)) rmSync(path.join(p, inner), { recursive: true, force: true, maxRetries: 5 });
      continue;
    }
    rmSync(p, { recursive: true, force: true, maxRetries: 5 });
  }
  for (const dir of structural(box)) mkdirSync(dir, { recursive: true });
  const fixed = new Set([...structural(box), box.mark].map(key));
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

/**
 * pi 包入口：用 Node 自己的模块解析，从 pi 的 package.json 所在位置按包名解析（包的自引用），条件
 * 导出的选择与 `import` 这个包时完全相同（Node 按 `exports` 对象里键的顺序取第一个匹配的条件）。
 * 需要子进程带 `--experimental-import-meta-resolve` 运行。没有 `name` 或 `exports`（自引用要求
 * 有 `exports`）、解析失败、解析结果不在包目录里，都认不出包入口。返回文件 URL。
 */
async function packageEntry(packageDir: string): Promise<string> {
  let pkg: { name?: unknown; exports?: unknown };
  try {
    pkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8")) as typeof pkg;
  } catch (error) {
    throw new Unverifiable(`无法读取 pi 的 package.json：${describe(error)}`);
  }
  if (typeof pkg.name !== "string" || pkg.exports === undefined || pkg.exports === null) {
    throw new Unverifiable("认不出 pi 的包入口：package.json 没有 name 或 exports");
  }
  let url: string;
  try {
    url = import.meta.resolve(pkg.name, pathToFileURL(path.join(packageDir, "package.json")).href);
  } catch (error) {
    throw new Unverifiable(`认不出 pi 的包入口：${describe(error)}`);
  }
  // Node 解析出的是真实路径；包目录本身可能经过符号链接。
  const dirs = [packageDir, await realpath(packageDir).catch(() => packageDir)];
  const file = url.startsWith("file:") ? fileURLToPath(url) : undefined;
  if (!file || !dirs.some((dir) => inside(dir, file))) throw new Unverifiable(`认不出 pi 的包入口：解析到了包目录以外的 ${url}`);
  return url;
}

async function loadFactories(packageDir: string): Promise<Record<ToolName, Factory>> {
  const entry = await packageEntry(packageDir);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(entry)) as Record<string, unknown>;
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

/**
 * 工具返回的文字内容。认得的形状：对象，`content` 是非空数组，每一项都是带字符串 `type` 的对象，
 * `type` 为 text 的项带字符串 `text`，至少有一项是 text。其他形状抛 `Unverifiable`。
 */
function toolText(name: ToolName, value: unknown): string {
  const content = value && typeof value === "object" ? (value as { content?: unknown }).content : undefined;
  const texts: string[] = [];
  const known =
    Array.isArray(content) &&
    content.every((c: unknown) => {
      if (!c || typeof c !== "object" || typeof (c as { type?: unknown }).type !== "string") return false;
      const { type, text } = c as { type: string; text?: unknown };
      if (type !== "text") return true;
      if (typeof text !== "string") return false;
      texts.push(text);
      return true;
    });
  if (!known || texts.length === 0) throw new Unverifiable(`${name} 工具的返回值形状不认识`);
  return texts.join("\n");
}

/** 预测目标的状态：文件、目录或不存在。 */
type State = "file" | "dir" | "missing";
const STATE_LABEL: Record<State, string> = { file: "文件", dir: "目录", missing: "不存在" };

function stateOf(p: string): State {
  let stat;
  try {
    stat = lstatSync(p);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw new Unverifiable(`无法查看沙箱里的 ${p}：${describe(error)}`);
  }
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "dir";
  throw new Unverifiable(`沙箱里的 ${p} 既不是文件也不是目录`);
}

/** 认得的错误：找不到文件或目录；目标是目录而要的是文件，或者反过来。 */
type ErrorKind = "notFound" | "wrongType";
const ERROR_LABEL: Record<ErrorKind, string> = { notFound: "找不到", wrongType: "类型不对" };

function errorKind(error: unknown): ErrorKind | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const message = describe(error);
  if (code === "ENOENT" || /ENOENT|not found|no such file/i.test(message)) return "notFound";
  if (code === "EISDIR" || code === "ENOTDIR" || /EISDIR|ENOTDIR|is a directory|not a directory/i.test(message)) return "wrongType";
  return undefined;
}

/** 各工具在预测目标为各种状态时应有的结果：正常执行（ok），或者报某一类错。 */
type Expected = "ok" | ErrorKind;
const EXPECTED: Record<"read" | "edit" | "ls" | "write", Record<State, Expected>> = {
  read: { file: "ok", dir: "wrongType", missing: "notFound" },
  edit: { file: "ok", dir: "wrongType", missing: "notFound" },
  ls: { file: "wrongType", dir: "ok", missing: "notFound" },
  write: { file: "ok", dir: "wrongType", missing: "ok" },
};

function label(name: ToolName, { input, cwd }: Vector): string {
  return `${name} ${show(input)}（cwd ${cwd}）`;
}

/** hostkit 对向量 `v` 预测的目标，必须在沙箱里：否则执行工具会访问沙箱外面。 */
function predict(name: ToolName, v: Vector, box: Sandbox): string {
  const predicted = name === "read" ? resolveReadToolPath(v.input, v.cwd) : resolveToolPath(v.input, v.cwd);
  if (!inside(box.root, predicted)) throw new Unverifiable(`${label(name, v)}：hostkit 预测的目标 ${predicted} 不在沙箱里`);
  return predicted;
}

const firstLine = (content: string) => content.split("\n", 1)[0]!;

/**
 * read、ls：执行一次，按输出里出现的布置标记（read 为文件内容的第一行，ls 为目录里的标记项）判断
 * 访问的是谁。预测的目标存在且类型对时，输出里必须恰好出现它一个的标记；否则工具必须报预期的那类错。
 */
async function checkOutput(
  name: "read" | "ls",
  factories: Record<ToolName, Factory>,
  box: Sandbox,
  tokens: Map<string, string>,
  v: Vector,
  out: string[],
): Promise<void> {
  const predicted = predict(name, v, box);
  const state = stateOf(predicted);
  const expected = EXPECTED[name][state];
  let expectedToken: string | undefined;
  if (expected === "ok") {
    expectedToken = name === "read" ? firstLine(readFileSync(predicted, "utf8")) : readdirSync(predicted).find((e) => e.startsWith(MARKER_PREFIX));
    if (!expectedToken) throw new Unverifiable(`${label(name, v)}：预测的目标 ${predicted} 里没有布置标记`);
  }
  const where = `hostkit 预测为 ${predicted}（${STATE_LABEL[state]}）`;
  const result = await execute(create(factories, name, v.cwd), name, { path: v.input });
  if (!result.ok) {
    const kind = errorKind(result.error);
    if (!kind) throw new Unverifiable(`${label(name, v)} 执行出错：${describe(result.error)}`);
    if (kind !== expected) out.push(`${label(name, v)}：${where}，pi 报${ERROR_LABEL[kind]}（${describe(result.error)}）`);
    return;
  }
  const output = toolText(name, result.value);
  const seen = [...tokens].filter(([, token]) => output.includes(token));
  if (seen.length === 1 && seen[0]![1] === expectedToken) return;
  const verb = name === "read" ? "读到" : "列出";
  if (seen.length === 0) throw new Unverifiable(`${label(name, v)} 的输出里认不出${verb}的是哪个${name === "read" ? "文件" : "目录"}`);
  const others = seen.filter(([, token]) => token !== expectedToken).map(([p]) => p);
  const also = others.length < seen.length;
  out.push(`${label(name, v)}：${where}，pi ${expected === "ok" ? "" : "没有报错，"}${verb}的${also ? "还有" : "是"} ${others.join("、")}`);
}

async function checkRead(factories: Record<ToolName, Factory>, box: Sandbox, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  const tokens = new Map([...lay.files].map(([p, content]) => [p, firstLine(content)]));
  for (const v of vectors) await checkOutput("read", factories, box, tokens, v, out);
}

async function checkLs(factories: Record<ToolName, Factory>, box: Sandbox, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  for (const v of vectors) await checkOutput("ls", factories, box, lay.markers, v, out);
}

/**
 * 执行一次改动文件的工具（edit、write），比较前后的快照。预测的目标存在且类型对时（write 的目标
 * 也可以不存在），只能是它被改成含 `marker` 的内容，新建的只有它和它的祖先目录；否则工具必须报
 * 预期的那类错，什么都不改。工具正常返回时先检查返回值的形状，认不出就是 unverifiable，即使它还改了别的
 * 文件（已有 mismatch 之后又出现 unverifiable 的，结果为 unverifiable）。之后把沙箱恢复原样。
 */
async function checkMutation(
  name: "edit" | "write",
  tool: Tool,
  params: unknown,
  v: Vector,
  predicted: string,
  marker: string,
  box: Sandbox,
  lay: Layout,
  out: string[],
): Promise<void> {
  const state = stateOf(predicted);
  const expected = EXPECTED[name][state];
  const where = `hostkit 预测为 ${predicted}（${STATE_LABEL[state]}）`;
  const before = snapshot(box);
  const result = await execute(tool, name, params);
  const after = snapshot(box);
  const changed = changes(before, after);
  try {
    if (result.ok) toolText(name, result.value);
    const files = changed.filter((p) => after.get(p) !== "dir");
    const extra = files.filter((p) => key(p) !== key(predicted));
    const extraDirs = changed.filter((p) => after.get(p) === "dir" && !inside(p, predicted));
    if (extra.length || extraDirs.length) {
      out.push(`${label(name, v)}：${where}，pi 改动的是 ${[...extra, ...extraDirs].join("、")}`);
      return;
    }
    if (!result.ok) {
      const kind = errorKind(result.error);
      if (!kind) throw new Unverifiable(`${label(name, v)} 执行出错：${describe(result.error)}`);
      if (kind !== expected) {
        out.push(`${label(name, v)}：${where}，pi 报${ERROR_LABEL[kind]}（${describe(result.error)}）`);
        return;
      }
      if (files.length) throw new Unverifiable(`${label(name, v)} 报错（${describe(result.error)}），却改动了 ${predicted}`);
      return;
    }
    if (expected !== "ok") throw new Unverifiable(`${label(name, v)}：${where}，pi 没有报${ERROR_LABEL[expected]}的错`);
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
    const predicted = predict("edit", v, box);
    const marker = `hostkit-pirules-edited-${serial(n++)}`;
    const params = { path: v.input, edits: [{ oldText: EDIT_LINE, newText: marker }] };
    await checkMutation("edit", create(factories, "edit", v.cwd), params, v, predicted, marker, box, lay, out);
  }
}

async function checkWrite(factories: Record<ToolName, Factory>, box: Sandbox, lay: Layout, vectors: Vector[], out: string[]): Promise<void> {
  let n = 0;
  for (const v of vectors) {
    const predicted = predict("write", v, box);
    // 比原内容长，改动一定改变文件大小。
    const marker = `hostkit-pirules-written-${serial(n++)}-${"x".repeat(64)}`;
    await checkMutation("write", create(factories, "write", v.cwd), { path: v.input, content: marker }, v, predicted, marker, box, lay, out);
  }
}

/**
 * grep、find：用自定义 operations 记下工具交给文件操作的路径。grep 的 isDirectory 记下路径后抛错，
 * 执行到此为止；find 的 exists 返回 true、glob 返回空列表。工具没有经过 operations、经过的次数
 * 不对、拿到的路径不止一个，或者 find 的返回值形状不认识，都无法核对。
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
    toolText("find", findResult.value);
    const findPath = String(findCalls[0]![1]);
    if (findPath !== predicted) out.push(`${label("find", v)}：hostkit 预测为 ${predicted}，pi 交给文件操作的是 ${findPath}`);
  }
}

/**
 * 在沙箱 `box`（已由 `enterSandbox` 建好）里核对 `packageDir` 处 pi 的文件类内置工具。不一致写进 `out`；
 * 无法核对时抛 `Unverifiable`。write 放在最后，只在前面全部一致时才执行：工具改了取家目录或解析路径
 * 的方式时，先由不改动文件的核对发现，免得 write 写到预测以外的地方。
 */
export async function checkTools(packageDir: string, box: Sandbox, out: string[]): Promise<void> {
  applySandbox(box);
  const factories = await loadFactories(packageDir);
  assertNothingBlocked();
  const cwds = toolBehaviorCwds(box.root);
  const inputs = toolBehaviorInputs(box.root);
  const vectors = cwds.flatMap((cwd) => inputs.map((input) => ({ input, cwd })));
  const readVectors = READ_PATH_VECTORS.inputs.map((input) => ({ input, cwd: box.read }));
  const missingVectors = cwds.flatMap((cwd) => MISSING_INPUTS.map((input) => ({ input, cwd })));
  const run = Math.random().toString(36).slice(2, 10);

  const files = layout(box, vectors, "file", run);
  await checkRead(factories, box, files, [...vectors, ...readVectors, ...missingVectors], out);
  await checkEdit(factories, box, files, [...vectors, ...missingVectors], out);
  await checkSearch(factories, vectors, out);
  const dirs = layout(box, vectors, "dir", run);
  await checkLs(factories, box, dirs, [...vectors, ...missingVectors], out);
  if (out.length) return;

  const writeVectors = [...vectors, ...readVectors, ...cwds.flatMap((cwd) => WRITE_NEW_INPUTS.map((input) => ({ input, cwd })))];
  const files2 = layout(box, vectors, "file", run);
  await checkWrite(factories, box, files2, writeVectors, out);
}
