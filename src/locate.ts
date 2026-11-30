import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { resolveToolPath } from "./paths.js";

export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
/** 支持的最低 pi 版本。更早的版本与 hostkit 不兼容。 */
export const MIN_PI_VERSION = "1.5.0";
/**
 * 支持的 pi 版本范围，没有上限：不低于 `MIN_PI_VERSION` 的正式版都支持。
 * 实际测过哪些版本由各宿主自己的已测名单记录，见 docs/design.md 的“pi 版本”。
 */
export const SUPPORTED_PI_RANGE = `>=${MIN_PI_VERSION}`;

/** pi 版本不受支持的原因。 */
export type PiUnsupportedReason = "too-old" | "prerelease" | "unparseable";

export interface PiInstall {
  /** `@earendil-works/pi-coding-agent` package directory (real path). */
  packageDir: string;
  /** package.json 的 `bin.pi`，1.5.0 起为 `dist/bundle/cli.js`。 */
  cliEntry: string;
  version: string;
  /** `version` 是否受支持，判断规则同 `isSupportedPiVersion`。 */
  supported: boolean;
  /** `supported` 为 false 时的原因；`supported` 为 true 时没有这个字段。 */
  unsupportedReason?: PiUnsupportedReason;
}

export interface LocatePiOptions {
  /** Package directory or the `cli.js` file inside it. */
  piPath?: string;
}

function hostkitError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const MIN_VERSION_PARTS = MIN_PI_VERSION.split(".").map(Number);

// SemVer 2.0.0 的版本号：数字部分不带前导零；预发布标识和构建元数据都是点分隔的非空标识，
// 预发布标识中的纯数字标识也不带前导零。
const NUMERIC = "0|[1-9]\\d*";
const PRERELEASE_ID = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const BUILD_ID = "[0-9A-Za-z-]+";
const SEMVER = new RegExp(
  `^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?(?:\\+${BUILD_ID}(?:\\.${BUILD_ID})*)?$`,
);

/**
 * 版本不受支持的原因，受支持时返回 undefined。按 SemVer 2.0.0 解析，不合语法的都算解析不了；
 * 构建元数据（`+…`）不影响判断。核心版本低于最低版本时报 `too-old`，优先于 `prerelease`。
 */
export function piUnsupportedReason(version: string): PiUnsupportedReason | undefined {
  const match = SEMVER.exec(version);
  if (!match) return "unparseable";
  const v = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i++) {
    if (v[i] !== MIN_VERSION_PARTS[i]) {
      if (v[i]! < MIN_VERSION_PARTS[i]!) return "too-old";
      break;
    }
  }
  return match[4] ? "prerelease" : undefined;
}

/** 版本能解析、不是预发布版、不低于 `MIN_PI_VERSION` 时为 true。 */
export function isSupportedPiVersion(version: string): boolean {
  return piUnsupportedReason(version) === undefined;
}

function missingInstall(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EHOSTKIT_PI_NOT_FOUND";
}

async function readPackage(dir: string): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  } catch (error) {
    if (missingInstall(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function installAt(dir: string): Promise<PiInstall> {
  const packageDir = await realpath(dir);
  const pkg = await readPackage(packageDir);
  if (!pkg || pkg.name !== PI_PACKAGE_NAME) {
    throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `${packageDir} is not the ${PI_PACKAGE_NAME} package`);
  }
  const bin = pkg.bin;
  const relative = typeof bin === "string" ? bin : (bin as Record<string, string> | undefined)?.pi;
  if (typeof relative !== "string" || !relative) throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `${packageDir}/package.json has no bin.pi`);
  const cliEntry = path.join(packageDir, relative);
  let cliInfo;
  try {
    cliInfo = await stat(cliEntry);
  } catch (error) {
    if (!missingInstall(error)) throw error;
    throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `pi entry ${cliEntry} does not exist`);
  }
  if (!cliInfo.isFile()) {
    throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `pi entry ${cliEntry} is not a file`);
  }
  const version = String(pkg.version ?? "");
  const unsupportedReason = piUnsupportedReason(version);
  return unsupportedReason
    ? { packageDir, cliEntry, version, supported: false, unsupportedReason }
    : { packageDir, cliEntry, version, supported: true };
}

async function fromPiPath(piPath: string): Promise<PiInstall> {
  let info;
  try {
    info = await stat(piPath);
  } catch (error) {
    if (!missingInstall(error)) throw error;
    throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `piPath ${piPath} does not exist`);
  }
  if (info.isDirectory()) return installAt(piPath);
  // A file inside the package (normally dist/bundle/cli.js): walk up to the package root.
  let dir = path.dirname(await realpath(piPath));
  for (let i = 0; i < 6; i++) {
    const pkg = await readPackage(dir);
    if (pkg?.name === PI_PACKAGE_NAME) return installAt(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw hostkitError("EHOSTKIT_PI_NOT_FOUND", `piPath ${piPath} is not inside the ${PI_PACKAGE_NAME} package`);
}

function managedInstallRoots(): string[] {
  const roots: string[] = [];
  const configuredRoot = process.env.PI_MANAGED_INSTALL_ROOT?.trim();
  if (configuredRoot) roots.push(path.resolve(configuredRoot));
  const configuredAgent = process.env.PI_CODING_AGENT_DIR;
  if (configuredAgent) {
    // The base uses pi normalizePath defaults: preserve Unicode spaces and a leading @.
    const agent = resolveToolPath(".", configuredAgent);
    roots.push(path.resolve(agent, "install"));
  }
  roots.push(path.join(homedir(), ".pi", "agent", "install"));
  return [...new Set(roots)];
}

async function fromManagedInstall(root: string): Promise<PiInstall | undefined> {
  try {
    const marker = JSON.parse((await readFile(path.join(root, "managed-install.json"), "utf8")).replace(/^\uFEFF/, ""));
    if (!marker || typeof marker !== "object" || marker.kind !== "pi-managed-install" || marker.schemaVersion !== 1 || marker.layout !== "releases-v1") return undefined;
    const version = (await readFile(path.join(root, "current-version"), "utf8")).trim();
    // A release identifier is a single directory name, never a relative path.
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) return undefined;
    const install = await installAt(path.join(root, "releases", version, "node_modules", ...PI_PACKAGE_NAME.split("/")));
    return install.version === version ? install : undefined;
  } catch (error) {
    // 缺失或损坏的安装可以回退；权限和 I/O 错误不能证明候选不可用。
    if (missingInstall(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function npmRootGlobal(): Promise<string> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, stdout: string) => {
      if (error) reject(hostkitError("EHOSTKIT_PI_NOT_FOUND", `npm root -g failed: ${error.message}`));
      else resolve(stdout.trim());
    };
    if (process.platform === "win32") {
      // npm is a .cmd script on Windows. Fixed arguments, no external input.
      const cmd = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
      execFile(cmd, ["/d", "/s", "/c", "npm root -g"], { windowsVerbatimArguments: true, windowsHide: true, timeout: 30_000 }, (e, out) =>
        done(e, String(out)),
      );
    } else {
      execFile("npm", ["root", "-g"], { timeout: 30_000 }, (e, out) => done(e, String(out)));
    }
  });
}

let globalRoot: Promise<string> | undefined;

/**
 * Finds pi through `piPath`, the official managed installation, then
 * `<npm root -g>/@earendil-works/pi-coding-agent`. Managed roots come from
 * `PI_MANAGED_INSTALL_ROOT`, `PI_CODING_AGENT_DIR/install`, then `~/.pi/agent/install`.
 * The npm root is cached for the lifetime of the process. Throws
 * `EHOSTKIT_PI_NOT_FOUND` when pi is not found.
 * Callers refuse to start managed sessions when `supported` is false. Supported
 * versions the host has not tested still run; see `checkPiRules`.
 */
export async function locatePi(opts: LocatePiOptions = {}): Promise<PiInstall> {
  if (opts.piPath) return fromPiPath(opts.piPath);
  for (const root of managedInstallRoots()) {
    const install = await fromManagedInstall(root);
    if (install) return install;
  }
  globalRoot ??= npmRootGlobal();
  let root: string;
  try {
    root = await globalRoot;
  } catch (error) {
    globalRoot = undefined;
    throw error;
  }
  const dir = path.join(root, ...PI_PACKAGE_NAME.split("/"));
  try {
    return await installAt(dir);
  } catch (error) {
    if (!missingInstall(error)) throw error;
    throw hostkitError(
      "EHOSTKIT_PI_NOT_FOUND",
      `pi is not installed globally (looked in ${dir}); install ${PI_PACKAGE_NAME} or set piPath`,
    );
  }
}
