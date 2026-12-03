# pi-hostkit 设计

> 版本 0.x：接口可能调整。会话写锁协议（`v1`）的兼容规则见“外部写者与协议版本”。

pi-hostkit 封装托管 pi 子进程时与操作系统相关的能力。pi-agora 的 daemon 和 pi-pane 的服务端都依赖它，两者彼此不依赖。

**本文是 pi-hostkit 的权威定义。** pi-pane 和 pi-agora 的文档只引用本文，不另行定义这些接口。修改本文中的共享协议（尤其是“会话写锁”）时，pane 和 agora 必须同时升级到兼容版本。

接口以 `src/*.ts` 的导出为准，本文的代码块是其摘录。源码结构、构建和测试见 [development.md](development.md)。

## 范围

| 模块 | 源码 | 内容 |
| --- | --- | --- |
| 定位 pi | `src/locate.ts` | 定位 pi 安装、检查版本 |
| RPC 传输 | `src/rpc.ts` | pi RPC 的 JSONL 传输 |
| 受管进程 | `src/process.ts`、`src/gate.ts`、`src/proctable.ts` | 启动受管进程（经启动门闩）、记录进程身份、终止整棵进程树 |
| 锁 | `src/locks.ts` | 单实例锁、会话写锁 |
| 密钥权限 | `src/secrets.ts` | 密钥目录与文件的权限 |
| 本地磁盘 | `src/localfs.ts` | 拒绝网络文件系统 |
| 路径 | `src/paths.ts` | 路径规范化与包含关系判断 |

不在范围内：业务概念（任务、会议、聊天视图）、HTTP 服务、鉴权协议。

## 故障处理不变式

系统调用可能失败，也可能只返回部分数据。下列规则适用于 TypeScript 与原生模块；修改任何系统边界时，须检查[边界与故障测试清单](failure-boundaries.md)。

1. **不存在必须有证据。** 权限、I/O、格式损坏、截断和无法查询均属于未知，不能当成路径不存在、进程已退出或容器已清空。Linux `stat` 解析失败时仅重读一次；只有重读明确返回缺失错误才算进程不存在，持续坏数据保留有界原文与长度。每种接口只接受其明确约定的缺失错误；本地磁盘探测只在 `ENOENT` 时上溯，不用 `existsSync` 吞掉查询错误。允许回退的安装候选与能力探测也不能把失败缓存为成功。
2. **归属与信号必须绑定身份。** Windows Job 首次登记身份与解析未知 PID 时，在同一个固定进程句柄上核对 Job 成员资格、创建时间和存活状态，不能把列举后的任意同 PID 进程登记为成员。每次终止都核对 PID 与创建时间，能固定目标时使用 pidfd 或已核对的 Windows 句柄。进程组经由仍属于该组的已核对成员发送；cgroup 只清理 hostkit 自己的 scope，逐 PID 退路还要核对成员资格。身份不符或无法核对时不能向替代进程发信号。
3. **独立目标互不门控。** 一个后代、父分支、子 cgroup 或信号阶段失败，不能中断其他可确认目标的清理。部分列举继续保留可读子树和已知身份；pi 的最终身份核对与停止不依赖子树查询成功。
4. **取得资源就有退出路径。** 取得锁、句柄、描述符或临时缓冲后，后续查询、校验、构造返回值失败都必须回收。资源释放本身失败也要交给调用方或报告；不能先宣布释放成功。POSIX `close` 被中断后不能盲目重试编号，避免关闭已复用的描述符。
5. **先提交，再改变状态。** 会话记录经排他临时文件和原子改名提交；失败时旧记录与已持有的锁状态保持可解释，不启动未登记的写者。普通释放先确认写者退出，再提交 `released`，最后释放内核锁；更新与释放串行执行，不能在释放后再写记录。
6. **未知残留必须可见。** 停止期间的操作失败写入 `StopReport.steps`，已知但无法确认退出的身份留在 `leftovers`。容器成员无法完整列出时用 PID 为 0、空创建时间的容器哨兵表示未知；空列表不代表查询成功。Windows Job 成员从列表移除后，已知身份仍须通过与 `isSameProcess` 相同的查询确认退出，不能单凭 Job 列表为空删去记录。快照覆盖范围仍只限已观察目标，不能因列表为空承诺整棵树已清空。
7. **清理不能掩盖原始故障。** 主操作与回收同时失败时保留两者；密钥文件写入或最终隐私复查失败时尝试删除本次创建的文件，不能删除排他创建之前就存在的文件。记录临时文件失败也要尝试回收，并报告回收错误。
8. **等待与缓冲有界。** 停止选项必须是合法的有限毫秒数；轮询、系统命令、原生扩容重试与记录改名重试有界。RPC 先序列化、再登记等待项，序列化与写失败不留下 pending、计时器、监听器或无限发送队列。
9. **故障测试不改变生产契约。** 测试使用内部依赖注入、独立进程的模块 mock 或隔离源码副本，不增加公开测试接口或生产环境变量开关。真实 pi、锁和记录测试使用临时 HOME 与数据目录，不读取或修改开发者的真实设置。

## 支持的平台

- Windows、macOS、Linux 同时支持。三个平台的行为在本文逐项写明；同一功能在不同平台上的结果一致，实现方式可以不同。各平台的覆盖范围不同之处（进程树终止）在 `StopReport.coverage` 中标明。
- Node.js 24 及以上（`package.json` 的 `engines`）。
- pi 1.5.0 及以上的正式版，没有版本上限，见“pi 版本”。

### 原生模块

Node 没有内置命名 mutex、`flock`、Job Object、进程创建时间查询、Windows ACL 和文件系统类型查询，这些能力由 pi-hostkit 自带的 N-API 模块提供（`src/native/hostkit_posix.c` 用于 macOS 和 Linux，`src/native/hostkit_win.c` 用于 Windows）。

- **选型理由**：锁的文件描述符或 mutex 句柄直接由宿主进程持有。宿主存活则锁在，宿主崩溃或被强杀则内核自动释放，符合会话写锁的语义。若由单独的辅助程序持锁，辅助程序单独崩溃时锁被释放，宿主和它的 pi 却仍在写，就会出现两个写者。
- **加载**：用 `node-gyp-build` 加载：有 `build/Release/`（node-gyp 从源码编译的产物）时用它，否则用 `prebuilds/<平台>-<架构>/` 中的预编译模块。安装时只在没有可用的预编译模块时才从源码编译。模块在第一次用到原生功能时才加载。
- **不需要原生模块的入口**：子路径 `pi-hostkit/paths` 只包含路径规则，不加载原生模块，供在 pi 进程里运行的扩展使用。
- Linux 的进程表从 `/proc` 读取，由 JavaScript 实现，不经原生模块。

### 本地磁盘

锁目录必须在本地磁盘上：网络文件系统上的 `flock` 和原子改名不可靠。

```ts
export function filesystemInfo(target: string): { local: boolean; type: string; path: string };
export function assertLocalFilesystem(target: string): void; // 非本地时抛出 EHOSTKIT_REMOTE_FS
```

- 先解析目标的真实写入路径，包括悬空符号链接的目标，再检查最深的已存在祖先；`path` 是实际检查的路径。仅 `ENOENT` 允许上溯，权限、I/O、非目录等错误直接传播，不能借用祖先卷的本地结论。原生卷查询失败也直接传播。
- macOS：`statfs` 的 `MNT_LOCAL` 标志；`type` 为 `f_fstypename`。
- Linux：按 `statfs` 的魔数把 nfs、smb、cifs、smb2、coda、afs、9p、fuse、ceph、gpfs、lustre、kafs、ncp、ncpfs 视为非本地，其余视为本地；`type` 为文件系统名或十六进制魔数。
- Windows：卷的驱动器类型为 remote、cdrom，或卷根是 UNC 路径（不含 `\\?\`、`\\.\` 设备路径）时视为非本地；卷路径查询失败或驱动器类型未知时直接抛错。
- `acquireInstanceLock` 检查 `scopeDir`，会话写锁检查共享锁目录。使用方的数据目录（如 agora 的 `AGORA_HOME`）由使用方自己调用 `assertLocalFilesystem`。

## 定位 pi

本文和其他文档中对 pi 行为的依据都以 pi 1.5.0 的文件为准，并在 pi 1.6.0 中核对过；两个版本内容或行号不同的地方分别注明。路径相对于 pi 包目录。

```ts
export function locatePi(opts?: { piPath?: string }): Promise<PiInstall>;
export function isSupportedPiVersion(version: string): boolean;
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
export const MIN_PI_VERSION = "1.5.0";
export const SUPPORTED_PI_RANGE = ">=1.5.0";
export type PiUnsupportedReason = "too-old" | "prerelease" | "unparseable";

export interface PiInstall {
  packageDir: string;   // pi 包目录（真实路径）
  cliEntry: string;     // package.json 的 bin.pi，1.5.0 起为 dist/bundle/cli.js
  version: string;      // package.json 的 version
  supported: boolean;   // 同 isSupportedPiVersion(version)
  unsupportedReason?: PiUnsupportedReason; // supported 为 false 时一定有值
}
```

查找顺序：

1. 配置项 `piPath`（pane 与 agora 各自的配置文件里同名）：可以是包目录，也可以是包内的文件（通常是 `cli.js`）；指向文件时向上最多查 6 层找到包目录。
2. 官方安装目录：依次尝试 `PI_MANAGED_INSTALL_ROOT`、`PI_CODING_AGENT_DIR/install`、`~/.pi/agent/install`，去重后检查。`PI_CODING_AGENT_DIR` 按 pi 1.5.0 `getAgentDir` 的默认 `normalizePath` 规则处理：支持 `~`、`file://` URL 和 Windows 的 `/c/...`、`/mnt/c/...`、`/cygdrive/c/...`；保留开头的 `@`、Unicode 空格和普通空白，不使用工具参数特有的剥除规则。`PI_MANAGED_INSTALL_ROOT` 仍只去除两端空白后按宿主当前目录解析。根目录的 `managed-install.json` 必须满足 `kind = "pi-managed-install"`、`schemaVersion = 1`、`layout = "releases-v1"`；读 `current-version`，再取 `releases/<版本>/node_modules/@earendil-works/pi-coding-agent`，包版本必须与该版本相同。不按最大版本挑选，也不缓存激活版本。版本文件只允许单个合法版本目录名，拒绝路径穿越。确认安装缺失或元数据损坏时继续后续候选；权限与 I/O 等系统查询错误直接传播，不把未知候选当成不存在。找到结构完整但不受支持的版本时返回 `supported: false`，不跳过它去选 npm 版本。
3. 全局 npm 根目录：执行 `npm root -g`，取 `<root>/@earendil-works/pi-coding-agent`。Windows 上 `npm` 是 `.cmd` 脚本，经 `%SystemRoot%\System32\cmd.exe /d /s /c "npm root -g"` 调用，参数固定，不拼接任何外部输入。结果缓存到进程退出（失败时不缓存）。
4. 都找不到时抛出 `EHOSTKIT_PI_NOT_FOUND`，提示安装 pi 或设置 `piPath`。

官方 Windows `install.ps1` 和 macOS/Linux `install.sh` 使用相同的 `releases-v1` 布局，默认在 agent 目录下的 `install` 中。目录和环境变量的依据为 pi 1.5.0 的 `dist/config.js`、`dist/package-manager-cli.js`、安装生成的 `pi-launcher.js`，并与 README 链接的官方安装脚本交叉核对。显式 `piPath` 无效时直接报错，不回退。

- 包目录的 `package.json` 的 `name` 必须是 `@earendil-works/pi-coding-agent`，`bin.pi` 的目标必须是普通文件，目录等非文件入口被拒；显式 `piPath` 不回退，损坏的官方候选继续查找其他候选。
- 哪些版本受支持见“pi 版本”。`supported` 为 false 时，使用方拒绝启动受管会话，提示改用支持的 pi 版本。
- 启动 pi 时用 `process.execPath`（Node）经启动门闩运行 `cliEntry`，不经 shell、`pi.cmd` 或 Git Bash，见“启动门闩”。

### pi 版本

`isSupportedPiVersion` 只拒绝三类版本，`unsupportedReason` 给出原因：

| 原因 | 条件 |
| --- | --- |
| `unparseable` | 不符合 SemVer 2.0.0 的语法，例如 `1.7`、`v1.7.0`、数字带前导零、预发布标识或构建元数据中有空段（`1.7.0-rc..1`、`1.7.0+`） |
| `too-old` | 核心版本低于 `MIN_PI_VERSION`（1.5.0）；带预发布标识时也报这个原因 |
| `prerelease` | 不低于 1.5.0 的预发布版本，如 `1.7.0-rc.1` |

构建元数据（`+…`）不影响判断：`1.7.0+build` 与 `1.7.0` 相同。

其余版本都受支持，没有上限。受支持的版本再分“已测过”和“未测过”：

- **已测名单**由各宿主自己维护。pane 和 agora 各自测试自己的行为，hostkit 的测试不覆盖它们，所以名单不放在 hostkit。名单格式统一为 `{ "tested": { "1.5": "1.5.0", "1.7": "1.7.0" } }`：键是次版本线，值是在三平台 CI 上实际通过的确切版本；同一次版本线上的补丁版本都算已测过。
- hostkit 自己的名单是仓库根目录的 `pi-tested.json`，只供 CI 使用：普通 CI 测名单中最旧和最新的确切版本，定时任务用 npm 上的最新正式版测试，通过后开 PR 把它加进名单，见 [development.md](development.md#跟踪-pi-最新版)。
- 宿主遇到未测过的版本时，可以调用 `checkPiRules` 核对 hostkit 照搬的 pi 规则在这个版本上是否仍然成立，再按自己的规则决定提示还是拒绝。

```ts
export function checkPiRules(install: PiInstall): Promise<PiRulesCheck>;
export type PiRulesCheck =
  | { ok: true }
  | { ok: false; reason: "mismatch" | "unverifiable"; details: string[] };
```

- **子进程**：比对在 `process.execPath` 运行的子进程 `dist/pirules-child.js` 中进行，带 Node 选项 `--experimental-import-meta-resolve`（解析包入口要用，见“工具的行为核对”）；子进程的工作目录是系统临时目录，不继承宿主的工作目录（那可能是用户的项目）。宿主先把系统临时目录解析成绝对路径（`TMPDIR`、`TEMP` 等是相对路径时按宿主的工作目录解析），用它作子进程的工作目录，并作为参数交给子进程，沙箱建在它下面；子进程不自己取临时目录，相对路径不会对换过的工作目录再解析一次。pi 的模块不加载进宿主进程，原因有四：pi 1.5.0 到 1.7.0 的参数模块在加载时经 Undici 替换全局 HTTP dispatcher；比对时要改 `process.env` 和进程的工作目录（指向沙箱，`applyAgentDirArg` 也会写 `process.env`）；要替换 Node 内置模块的函数，拦下联网和创建子进程；Node 按文件 URL 缓存模块，pi 在同一目录原地升级后，同一进程再加载拿到的仍是旧模块。子进程超过 60 秒没有结束（随后被强制终止）、启动失败、退出码不为 0、没有给出可识别的结果时，返回 `unverifiable`。
- **结果的回传**：宿主为每次比对生成一个一次性标记，写进子进程的 stdin 后关闭 stdin；子进程在加载 pi 的模块之前读出它。比对结果是 `<标记> <PiRulesCheck 的 JSON>` 一行，写到文件描述符 3 上一条单独的管道（`PIRULES_RESULT_FD`）。宿主只认这条管道的内容恰好是一行、以本次标记开头、JSON 形状正确的结果。子进程的 stdout 被丢弃，pi 的模块写 stdout 不影响结果；它们读不到已经消费掉的标记，写到管道里的内容也会让结果变成认不出（`unverifiable`），无法冒充 `ok`。这个标记防不住已加载进子进程的 pi 模块篡改结果：它们可以在比对结束前改写同一进程中的 `JSON.stringify` 或 `writeSync`，把 `mismatch` 写成 `ok`。要做到这一点，pi 自己的代码必须是恶意的，而 pi 本来就以同一用户的身份运行，所以不防这种情况。
- **残留进程**：宿主被强制结束后，子进程靠自己的定时器在同样的时限后退出；但 pi 的模块在加载时陷入同步死循环时这个定时器不会触发。超时后宿主只终止子进程本身，不处理它的后代。这两种情况见 issue #18。
- **步骤**：子进程依次读出一次性标记；删除以前的比对留下的旧沙箱；建沙箱并写下归属标记；把本进程的工作目录和环境变量指向沙箱；拦下联网和创建子进程等操作；比对参数解析；加载 pi 的包入口；再设一次沙箱的工作目录和环境变量（撤销参数比对期间 pi 的模块可能做的修改），核对工具；离开并删除沙箱；写回结果。
- **沙箱**：系统临时目录下用 `mkdtemp` 建的 `hostkit-pirules-sandbox-XXXXXX`，以它的真实路径为根 `R`：
  - 归属标记：建好 `R` 后第一件事是写 `R/.hostkit-pirules-sandbox`，内容是 `{"owner":"pi-hostkit checkPiRules","root":"<R>"}`。写不了时删除 `R`，结果为 `unverifiable`。
  - 目录：`R/w`、`R/w/sub`（工具的工作目录）、`R/w/read`（读文件路径的变体）、`R/home`（家目录）、`R/agent`（agent 目录）、`R/p`（比对子进程自己的工作目录）、`R/tmp`（临时目录），以及 grep 用的占位程序 `R/agent/bin/rg`（Windows 为 `rg.exe`）：空文件，权限 `0600`。
  - 工作目录：子进程的工作目录换到 `R/p`。它不是任何工具的工作目录，工具改为相对进程的工作目录解析路径时，读不到预测的目标，写下的文件落在 `R/p` 里，都会被发现。
  - 环境变量：`HOME`、`USERPROFILE` 指向 `R/home`；`TMPDIR`、`TEMP`、`TMP`、`XDG_RUNTIME_DIR` 指向 `R/tmp`；`APPDATA`、`LOCALAPPDATA`、`XDG_CONFIG_HOME`、`XDG_CACHE_HOME`、`XDG_DATA_HOME`、`XDG_STATE_HOME` 指向 `R/home` 下的对应目录；`PI_CODING_AGENT_DIR` 指向 `R/agent`，删除 `PI_CODING_AGENT_SESSION_DIR`；`PI_OFFLINE=1`；`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`（含小写形式）指向连不上的 `http://127.0.0.1:9`，删除 `NO_PROXY`。这些变量在加载 pi 的任何模块之前设好，因为 pi 1.5.0 在模块加载时就读取 agent 目录。
  - 向量中的绝对路径、`file:` URL、`~` 和 `..` 都用沙箱的路径构造，解析后落在 `R` 之内；hostkit 预测的目标不在 `R` 之内时不执行工具，结果为 `unverifiable`。比对不碰真实的家目录和项目。
  - 比对结束前先把工作目录换到 `R` 的上一级（Windows 上删不掉某个进程的工作目录），再删除沙箱。子进程被强制结束时沙箱来不及删除；下一次比对开始时，删除系统临时目录中同时满足以下条件的项：名字是 `hostkit-pirules-sandbox-` 加 6 个字母或数字；本身是目录（不是链接）；修改时间超过 1 小时；有归属标记，标记是普通文件（不是链接），内容与按这个目录的真实路径写出的标记完全相同；POSIX 上目录和标记都属于当前用户。一次比对最长 60 秒，期间沙箱根目录的内容一直在变，所以 1 小时内修改过的沙箱不会是遗留的。证明不了是比对建的目录，名字和时间符合也不删。
- **拦截**：加载 pi 的模块之前替换下表中的函数，替换后的函数抛错并记下这次尝试，再用 `syncBuiltinESMExports` 同步给 ESM 的具名导入。加载包入口后和每次执行工具后，只要有记录就是 `unverifiable`，工具吞掉了错误也一样。

  | 途径 | 处理 |
  | --- | --- |
  | `child_process` 的 `spawn`、`spawnSync`、`exec`、`execSync`、`execFile`、`execFileSync`、`fork` | 拦下 |
  | 直接用 `ChildProcess` 类、`cluster.fork` | 拦下 `ChildProcess.prototype.spawn`（上一行除同步函数外的函数最终也经过它） |
  | `worker_threads` 的 `Worker` | 拦下。Worker 线程有自己的一份内置模块，主线程的替换管不到它，所以不许创建 |
  | `process.binding` | 只放行不能联网、创建子进程或打开调试端口的内部模块（`fs`、`buffer`、`util` 等，见 `HARMLESS_BINDINGS`）；`spawn_sync`、`process_wrap`、`tcp_wrap`、`pipe_wrap`、`udp_wrap`、`cares_wrap`、`inspector` 等，以及不在名单里的，一律拦下 |
  | `process.dlopen`（加载原生模块） | 拦下。原生模块可以直接调用系统接口 |
  | `process.execve` | 拦下 |
  | `process.chdir` | 拦下。比对自己在拦截之前取得原函数，只用它进出沙箱 |
  | `net.Socket.prototype.connect` | 拦下；`net.connect`、`tls.connect`、`http`、`http2`、`fetch`、`WebSocket` 都经过它 |
  | `net.Server.prototype.listen` | 拦下，TCP 端口、命名管道和 Unix 套接字都包括在内 |
  | `dns`、`dns.promises` 及其 `Resolver` 的 `lookup*`、`resolve*`、`reverse*` | 拦下 |
  | `dgram.createSocket`，`dgram.Socket` 的 `bind`、`connect`、`send` | 拦下 |
  | `inspector.open`（打开调试端口） | 拦下 |
  | 经文件系统打开命名管道或 Unix 套接字、向其他进程发信号（`process.kill`） | 不拦截，见“局限” |

- **参数解析的比对**：用 `src/pirules-vectors.ts` 的 `argsVectors` 逐项比较。版本不低于 1.7.0（或解析不了）时用 `dist/cli/agent-dir-arg.js` 的 `applyAgentDirArg` 加 `dist/cli/args.js` 的 `parseArgs`，对照 `parsePiArgs` 的 `"1.7"` 规则；更早的版本只用 `parseArgs`，对照 `"1.5"` 规则（见“pi 参数规则”）。`parseArgs` 的诊断只认 `{ type: "error" | "warning", message: string }`，其他形状为 `unverifiable`。pi 的解析过程对 `process.env` 的修改在每个向量之后撤销。
- **工具的行为核对**（`src/pirules-tools.ts`）：从 pi 的包入口加载 `createReadTool`、`createWriteTool`、`createEditTool`、`createLsTool`、`createGrepTool`、`createFindTool`，在沙箱里创建工具并调用它的 `execute`，看它实际访问的是不是 hostkit 的规则预测的目标（read 为 `resolveReadToolPath`，其余为 `resolveToolPath`，见“路径规范化”）。核对不分析工具的代码，工具经由哪个模块、用什么写法取得路径函数都不影响结果。
  - 包入口：用 `import.meta.resolve(<package.json 的 name>, <package.json 的文件 URL>)` 按包名自引用解析，由 Node 自己选条件导出（按 `exports` 对象里键的顺序取第一个匹配的条件），与 `import` 这个包时选出的入口相同。`package.json` 没有 `name` 或 `exports`（自引用要求有 `exports`）、解析失败、解析结果不在包目录（或它的真实路径）里时为 `unverifiable`。
  - 输入（`toolBehaviorInputs`）：`.`、相对路径、`./`、`../`、`dir/../`、`@`、`@@`、`~`、`~/`、`@~/`、`~\`、Unicode 空格（`U+00A0`、`U+2003`、`U+3000`、`U+202F`）、开头的空格、指向沙箱的 `file:` URL、沙箱里的绝对路径、`@` 加绝对路径；Windows 上再加由沙箱路径构造的 `/c/…`、`/C/…`、`/mnt/c/…`、`/cygdrive/c/…`。
  - 工作目录（`toolBehaviorCwds`）：`R/w`、`R/w/sub`、`~`。每个输入与每个工作目录组合执行一次。
  - read、edit、ls 另用 `MISSING_INPUTS`（`missing.txt`、`~/missing.txt`，与每个工作目录组合），预测的目标不存在。read 另用 `READ_PATH_VECTORS`：在 `R/w/read` 下放 macOS 截图名（窄不换行空格）、NFD 加弯引号的文件名、NFD 文件名和一个普通文件，输入是它们的普通写法和一个不存在的文件。write 另用 `READ_PATH_VECTORS` 的输入和 `WRITE_NEW_INPUTS`，后者的目标和它的父目录都还不存在。
- **各工具的核对方式**：执行前先看预测的目标是文件、目录还是不存在。read、edit 的目标应当是文件，ls 的应当是目录，write 的应当是文件或不存在。类型不对时工具应当报类型不对的错（`EISDIR`、`ENOTDIR`、is a directory、not a directory 一类），不存在时应当报找不到（`ENOENT`、not found 一类）。工具报的错与预期的类别不同为 `mismatch`，认不出类别为 `unverifiable`。edit、write 正常返回时先检查返回值的形状，认不出为 `unverifiable`，即使它还改了预测目标以外的文件（见“结果”：已有不一致之后又核对不了的，结果是 `unverifiable`）。
  - **read**：每个预测的目标放一个内容唯一的文件。容易混淆的其他解释也各放一个内容不同的诱饵文件：不去掉 `@`、去掉全部 `@`、不换 Unicode 空格、不展开 `~` 或 `file:` URL，都按字面相对工作目录解析。目标是文件时，输出里必须恰好出现它一个的内容；出现了诱饵的内容（无论有没有同时出现目标的内容）为 `mismatch`，哪个文件的内容都没有为 `unverifiable`。目标不存在或是目录时，工具没有报错而输出了某个文件的内容为 `mismatch`。
  - **edit**：每个文件里有一行 `hostkit-pirules-edit-me`，edit 把它换成唯一的标记。比较执行前后整个沙箱的快照（目录，文件的大小和修改时间）：只有预测的文件被改了、而且含有标记，才算一致；改了别的文件或建了别的目录为 `mismatch`。目标不存在或是目录时，工具应当报错而且什么都不改。每次核对后把沙箱恢复原样。
  - **ls**：预测的目标和诱饵都建成目录，每个目录里放一个名字唯一的标记项，输出里必须恰好出现预测目录的标记项；出现了其他目录的为 `mismatch`。
  - **grep、find**：两者平时调用外部程序 rg、fd，pi 找不到时会联网下载。核对时给工厂传自定义的 `operations`，记下工具交给文件操作的路径，不运行 rg、fd：grep 的 `isDirectory` 记下路径后抛错，执行到此为止；find 的 `exists` 返回 true、`glob` 返回空列表，必须恰好先 `exists` 后 `glob` 各一次、路径相同。grep 在解析路径之前要先经 `ensureTool` 找到 rg，沙箱里的占位文件让它找到；占位文件不会运行（创建子进程被拦下，空文件也没有执行权限）。工具没有经过 `operations`、经过的次数或顺序不对、路径不止一个，都是 `unverifiable`。
  - **write**：放在最后，只在前面的核对全部一致时才执行，核对方式同 edit。工具改变了取家目录或解析路径的方式时，先由不改动文件的核对发现，免得写到预测以外的地方。
  - **返回值**：read、ls、edit、write、find 正常结束时，返回值必须是对象，`content` 是非空数组，每一项都是带字符串 `type` 的对象，`type` 为 `text` 的项带字符串 `text`，并且至少有一项是 `text`。其他形状（包括 `undefined`）为 `unverifiable`。

  每次执行限时 10 秒。pi 1.5.0、1.6.1、1.7.0 上每次比对在 Windows 上执行 read 77 次、edit 72 次、ls 72 次、grep 66 次、find 66 次、write 77 次；其他平台没有 4 个盘符形式的输入，每个工具少 12 次。
- **结果**：全部一致为 `ok`；有不一致为 `mismatch`，`details` 列出前 20 处，再加一条剩余的处数。不一致包括：参数解析的字段不同；工具访问了预测目标以外的文件或目录（包括同时访问了预测目标和别的目标）；工具报的错与预测目标的状态不符（例如 hostkit 预测的文件存在而 pi 报找不到）；预测目标不存在或类型不对时工具没有报错，却访问了别的目标；grep、find 交给文件操作的路径不同。以下情况为 `unverifiable`：私有模块或包入口找不到、加载出错、导出的不是函数；工厂抛错或返回的工具没有 `execute`；返回值或诊断的形状不认识；执行抛出认不出类别的错误或超过 10 秒；输出里认不出读到或列出的是哪个文件；预测的目标不在沙箱里；尝试了“拦截”中的操作；沙箱建不了；子进程没有给出结果。已经发现不一致之后，后面的核对无法进行时，结果也是 `unverifiable`：两者都不是 `ok`，宿主都不应当放行。函数不会 reject。`details` 只供显示，不要按内容做判断。
- **版本差异**：`agent-dir-arg.js` 从 pi 1.7.0 起才有。版本低于 1.7.0 时不加载这个模块，含 `--agent-dir` 的向量按未知选项比对；1.7.0 起（包括版本号解析不了时）缺少它就是 `unverifiable`。
- **缓存**：结果按 pi 包目录和版本缓存在当前进程内，同一个 pi 只比对一次；子进程本身失败得到的 `unverifiable` 不缓存，下次调用重新比对。本机（Windows）一次比对约 2.8 秒，大部分是加载 pi 的模块和执行约 430 次工具的时间。
- **局限**：
  - 只能发现向量覆盖到的差异。pi 在 `main` 里新增的、不在上述模块中的参数预处理（类似 1.7.0 新增 `--agent-dir` 那样另建模块），以及工具对向量以外的输入另做的路径处理，都发现不了；这类变化靠定时 CI 跟踪和人工核对。
  - UNC 路径（会访问网络）和非 Windows 平台上的 `/c/…`、`/mnt/…`、`/cygdrive/…`（位于根目录下，不在沙箱里）不实际执行。它们只由 `test/pirules-paths.test.mjs` 把 hostkit 的路径函数与所装 pi 的私有函数 `resolveToCwd`、`resolveReadPathAsync`、`normalizeWindowsShellPath` 做函数级比对，CI 只在已测名单中最旧和最新的版本上运行；未测过的版本在这些输入上没有保证。
  - grep、find 核对的是工具交给文件操作的路径，不是 rg、fd 实际打开的文件：pi 把路径交给 rg、fd 之后的处理不在核对之内。
  - 运行中的 pi 由 `dist/bundle/cli.js` 启动，加载的是打包后的代码；核对执行的是同一次构建产出的包入口 `dist/index.js` 及其加载的模块。
  - 沙箱靠“工具能用到的路径起点都在沙箱里”保证读写不出沙箱：工作目录、家目录、临时目录、用户数据目录、agent 目录和全部向量都指向沙箱，write 只在其他工具全部一致后才执行。文件系统调用本身没有拦截，工具在代码里写死沙箱外的绝对路径时拦不住。
  - 拦截只覆盖“拦截”表中的途径。经文件系统打开命名管道或 Unix 套接字与其他进程通信、向其他进程发信号，都不拦截，也发现不了。与结果的回传一样，这里不防恶意的 pi。
  - 沙箱删不掉时，结果不是 `ok` 的在 `details` 末尾加一条说明；结果是 `ok` 的只写到子进程的 stderr（宿主丢弃），`{ ok: true }` 的形状不变。子进程超时被强制结束时留下的沙箱，要等之后某一次比对开始时才删除；之后不再比对的，沙箱一直留在系统临时目录里。子进程恰好在建好沙箱、还没写下归属标记时被结束的，那个空目录证明不了是比对建的，不会被删除。

## RPC 传输

pi RPC 是严格的 JSONL：每条记录是一个完整的 JSON 对象，以 LF 结尾（依据：`docs/rpc.md` 的 Framing 一节）。

```ts
export interface RpcTransport {
  send(cmd: RpcCommand, opts?: { timeoutMs?: number }): Promise<RpcResponse>; // 按 id 关联响应
  onEvent(listener: (ev: RpcEvent) => void): () => void;                    // 会话事件
  onUiRequest(listener: (req: ExtensionUiRequest) => void): () => void;     // extension_ui_request
  respondUi(res: ExtensionUiResponse): void;                                 // 写 extension_ui_response
  closeInput(): void;                                                        // 关闭子进程 stdin
  onError(listener: (error: Error) => void): () => void;                    // 协议错误与流错误
  onDiagnostic(listener: (d: RpcDiagnostic) => void): () => void;          // 被丢弃的响应
  readonly closed: Promise<void>;                                            // stdout 结束时 resolve
}

export type RpcDiagnostic =
  | { kind: "late_response"; response: RpcResponse }       // 超时之后才到的响应
  | { kind: "unmatched_response"; response: RpcResponse }; // 没有对应命令的响应

export class StdioRpcTransport implements RpcTransport {
  constructor(stdin: Writable, stdout: Readable, opts?: { maxRecordBytes?: number; maxQueuedBytes?: number });
}
export class JsonlSplitter { /* 按 LF 切分字节流，供测试和其他传输复用 */ }
```

- **只按 LF 切分**：stdout 按字节流读，遇到 `\n` 切出一条记录，去掉末尾一个可选的 `\r`，再按 UTF-8 解码（LF 不会出现在多字节 UTF-8 序列中间）。不用 Node 的 `readline`：它还会在 `U+2028`、`U+2029` 处切分，而这两个字符可以合法出现在 JSON 字符串里。
- **写入**：门闩放行行、普通 RPC 和 UI 回应共用一个 FIFO。每条 RPC 先序列化为 JSON 加 LF，再登记等待响应的条目和计时器；序列化失败不留下 pending 或计时器。`write()` 返回 false 后等待 `drain`，再写下一条。
- **发送缓冲上限**：`maxQueuedBytes` 默认 64 MiB，必须是正安全整数；`SpawnSpec` 的值还必须容纳完整的门闩放行行，否则在拉起子进程前以 `EINVAL` 拒绝；按 UTF-8 字节数计入 LF、内部队列和已交给流但写回调尚未完成的数据。超过上限时，该次 `send` 以 `EHOSTKIT_RPC_QUEUE_FULL` 拒绝，`respondUi` 同步抛出同码错误，不让传输失效。超时不撤回已排队的数据，但队列总字节数受上限约束；调用方应限制单条消息和并发发送量。序列化本身仍需临时内存，上限不约束调用方持有的消息或序列化期间的内存。
- **分发**：`type` 为 `response` 的记录按 `id` 交给等待中的 `send`；`extension_ui_request` 交给 `onUiRequest`；其余交给 `onEvent`。
- **单条记录上限**：默认 64 MiB（`DEFAULT_MAX_RECORD_BYTES`，含图片的消息可能很大）。
- **协议错误**：记录超过上限、不是合法 JSON、不是带字符串 `type` 的对象，或 stdout 结束时留有不以 LF 结尾的半条记录，都是协议错误（`RpcProtocolError`，`EHOSTKIT_RPC_PROTOCOL`）。传输层随即失效：通过 `onError` 报告，未完成的命令以该错误拒绝，之后的 `send` 也被拒绝。使用方应终止该次运行。
- **关闭**：`closeInput` 拒绝后续入队，按顺序把已排队的数据交给流后关闭 stdin。stdin 提前关闭或写入错误使传输失效，并清理队列、pending、计时器和 `drain` 监听器。stdout 结束时 `closed` resolve，未完成的命令以 `RpcClosedError`（`EHOSTKIT_RPC_CLOSED`）拒绝。
- **id**：写到 pi 的 `id` 一律由传输层生成（`hk-<序号>`），同一个传输对象内不重复；调用方在 `cmd.id` 里给的 id 不发给 pi，只在返回的响应里替换回去。所以调用方重复使用自己的 id 也不会让响应错配。
- **超时**：`send` 默认不设超时。设置 `timeoutMs` 时，到期后以 `RpcTimeoutError`（`EHOSTKIT_RPC_TIMEOUT`）拒绝；之后到达的响应作为 `late_response` 诊断报告。传输层只记住最近 1024 个超时的 id，更早的迟到响应报告为 `unmatched_response`；wire id 不重复，所以迟到响应不会交给新的命令。`abort` 必须设超时，见“进程树终止”。
- **监听器异常**：监听器抛出的异常不算协议错误，传输层继续工作；异常在微任务中重新抛出，由进程的未捕获异常处理。
- 不用 pi 自带的 `RpcClient`：它的公开声明里没有回应扩展 UI 请求的接口（依据：`dist/modes/rpc/rpc-client.d.ts`）。

## 受管进程与进程身份

```ts
export function spawnManaged(spec: SpawnSpec): Promise<ManagedProcess>;

export interface SpawnSpec {
  argv: string[];               // [cliEntry, ...pi 参数]，以 process.execPath 经启动门闩执行
  cwd: string;                  // 作为 spawn 参数，不调用 process.chdir()
  env: Record<string, string>;  // pi 的完整环境变量，不与宿主的环境合并
  runId: string;                // 使用方分配
  instanceId: string;           // 使用方（daemon 或 pane 服务端）本次启动的实例 id
  startHeld?: boolean;          // 停在启动门闩直到 release()，默认 false
  containment?: "auto" | "snapshot"; // Linux：auto 在可用时使用 cgroup v2，snapshot 强制快照模式
  maxRecordBytes?: number;      // RPC 单条记录上限，默认 64 MiB
  maxQueuedBytes?: number;      // RPC 发送缓冲上限，默认 64 MiB
  snapshotIntervalMs?: number;  // 快照模式下工具执行期间的快照间隔，默认 5000
}

export interface ProcessIdentity {
  pid: number;
  startTime: string;            // 操作系统记录的进程创建时间，格式因平台而异，只比较相等
  runId: string;
  instanceId: string;
  cgroup?: string;              // Linux cgroup v2：所在 scope 目录的绝对路径
}

export interface ManagedProcess {
  readonly identity: ProcessIdentity;
  readonly rpc: RpcTransport;
  readonly coverage: StopCoverage;   // stop 将报告的覆盖范围
  readonly held: boolean;            // release() 之前为 true
  release(): void;                   // 放行启动门闩，可重复调用
  stop(opts?: StopOptions): Promise<StopReport>; // 并发和重复调用共享同一结果
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  onStderr(listener: (chunk: string) => void): () => void;
  stderrTail(): string;              // stderr 的最后 64 KiB
}

export function isSameProcess(id: Pick<ProcessIdentity, "pid" | "startTime">): Promise<"alive" | "gone">;
export function stopByIdentity(id: ProcessIdentity, opts?: StopOptions): Promise<StopReport>;
export function readIdentity(pid: number, runId: string, instanceId: string): ProcessIdentity | null;
export function currentProcessIdentity(instanceId: string, runId?: string): ProcessIdentity; // 宿主自身，用于 LockHost
export function linuxCgroupSupport(): Promise<string | null>; // 可用时返回 systemd-run 的路径
export function listProcesses(): ProcessRow[];
export function processInfo(pid: number): ProcessRow | null;
```

- 使用方把 `ProcessIdentity` 持久化（agora 写入 `process_runs` 表，pane 写入自己的运行记录；会话写锁的共享记录也保存它）。
- `spawnManaged` 在进程身份已读出、Windows 上已加入 Job Object、Linux cgroup 模式下已进入自己的 scope 之后才返回。启动失败时杀掉已启动的进程并抛出错误：进程在启动中退出或没有进入 scope 时为 `EHOSTKIT_SPAWN`，加入 Job 失败时为原生模块报告的错误。
- POSIX 上进程以 `detached` 方式启动，自成进程组（pgid 等于它的 pid）；Windows 上 `windowsHide: true`。
- stderr 一直被读取（避免管道塞满），最后 64 KiB 保存在 `stderrTail()` 里，供退出诊断使用。

### 启动门闩

宿主必须在 pi 打开会话文件、启动任何子进程之前记下它的进程身份（会话写锁的 `writer`），Windows 上还要先把它加入 Job Object。pi-hostkit 用一个启动门闩做到这一点，三个平台的做法相同：

1. `spawnManaged` 运行 `process.execPath dist/gate.js <cliEntry> <pi 参数…>`。
2. gate 从 stdin 逐字节读一行（最多 256 字节）。逐字节读取保证放行行之后的 RPC 输入不被 gate 消耗。
3. 这一行等于 `pi-hostkit-gate-release-v1`（`GATE_RELEASE_LINE`）时，gate 把 `process.argv` 设为 `[node, cliEntry, ...pi 参数]`，再 `import(cliEntry)` 加载 pi。pi 与 gate 是同一个进程，PID 和创建时间不变。
4. stdin 结束或内容不符时，gate 以退出码 75（`GATE_REFUSED_EXIT_CODE`）退出，不加载 pi。

放行规则：

- `startHeld` 为 false（默认）时，`spawnManaged` 在返回前放行。
- `startHeld` 为 true 时，进程停在 gate，直到调用 `release()`。放行前 `rpc.send` 和 `rpc.respondUi` 抛出 `RpcClosedError`。
- 放行前调用 `stop()` 会关闭 stdin，gate 以退出码 75 退出。宿主被杀时 stdin 的管道关闭，gate 同样自行退出，不会在宿主不在的情况下加载 pi。
- 会话写锁的 `spawnWriter` 按“停在 gate → 写入 `writer` → 放行”的顺序使用门闩，见“取得锁之后”。

pi 启动后用扩展在 `session_start` 中握手、宿主写入记录后再放行的办法不能作为门闩：到达握手点之前，pi 已经可能改写会话文件（见“取得锁的时机”）。

### 启动失败回收

身份登记、Job 分配、RPC/受管对象构造或放行后的停止失败时，统一关闭并销毁 gate 的输入流，再尝试终止仍未确认退出的子进程。回收同时收集 `ChildProcess.kill()` 抛错、返回 `false` 和 `error` 事件；返回 `false` 只有在随后明确确认退出时才视为无需发送。Job 句柄只关闭一次，已由停止路径处理的句柄不重放关闭。

退出确认最多等待 2 秒，查询未知不当作已退出。无法确认时，回收错误的 `cause` 含 PID、已取得的进程身份和子进程错误列表；聚合错误保留启动首错及其错误码，调用方可以定位仍未确认退出的进程。状态未知时的延后 `error` 也保存在该列表中。

### 进程身份

判断一个记录中的进程是否还活着，必须 PID 存在、创建时间相同，且不是僵尸进程；只有 PID 相同不算。任何终止操作之前都先做这项检查，身份不符时不发信号。能把目标固定住时（见“快照模式”中的 pidfd 和 Windows 句柄），检查之后 PID 被复用也不会误发；固定不住的情况在检查和发送之间仍有复用的可能，见“剩余风险”。

查询进程表失败（权限、I/O 错误等）时抛出错误，不返回“不存在”：`processInfo` 只在进程确实不存在时返回 `null`，`isSameProcess` 只在确实不存在或身份不符时返回 `gone`。所以“无法判断”不会被当成“已退出”。

| 平台 | `startTime` 的取法 |
| --- | --- |
| Linux | `<boot_id>:<ticks>`：`/proc/sys/kernel/random/boot_id` 加 `/proc/<pid>/stat` 第 22 字段（开机后的时钟滴答数）。boot_id 每次开机都变，所以机器重启后记录的身份不再匹配。不用 `/proc/stat` 的 `btime` 换算绝对时间：两次读取之间它可能相差 1 秒。 |
| macOS | `sysctl(KERN_PROC)` 中的启动时间（`p_starttime`），格式 `秒.微秒`（微秒 6 位） |
| Windows | `NtQuerySystemInformation(SystemProcessInformation)` 中的创建时间（FILETIME，100 纳秒单位）的十进制数，与 `GetProcessTimes` 的值相同 |

Linux 读取 `/proc/<pid>/stat` 后遇到空内容、字段不足或字段格式错误时，再读取一次同一文件。重读确认 `ENOENT` 或 `ESRCH` 时返回 `null`；重读有效时使用该次内容；持续无法解析时抛出 `EHOSTKIT_PROC`，错误消息与内部诊断 `statReads` 保留两次内容的 UTF-8 字节长度及各自前 256 个 UTF-16 字符。重读的权限、I/O 等错误仍直接传播，并通过内部诊断 `statParseError` 保留首次解析故障，不能把重试失败当成进程已退出。

进程表的父进程、进程组和创建时间必须来自同一个进程：macOS 用 `sysctl(KERN_PROC_ALL)`，Windows 用 `NtQuerySystemInformation`，两者都一次返回整张表。不用 Windows 的 Toolhelp 快照：它只给父 PID，再按 PID 打开进程读创建时间时，PID 可能已经属于另一个进程，会把无关进程误认为后代。

- 只比较相等，不跨平台解析。按创建时间排序只用于“子进程不能早于父进程”的检查（见“快照模式”）。
- 僵尸进程（POSIX 上已退出未回收）视为已退出；Windows 上已退出但句柄未关闭的进程同样视为已退出。

## 进程树终止

目标：停止一个受管 pi 后，它启动的命令进程（包括 `bash` 工具的后台进程和孙进程）都不留下。能否保证取决于平台，由 `coverage` 标明。

```ts
export interface StopOptions {
  abortTimeoutMs?: number;      // RPC abort 的等待上限，默认 10000
  graceMs?: number;             // 关闭 stdin 后等待自行退出，默认 5000
  termGraceMs?: number;         // POSIX：SIGTERM 后等待，默认 3000
}

export type StopCoverage = "job_object" | "cgroup" | "snapshot_visible";

export interface StopReport {
  steps: { step: string; at: string; ok: boolean; detail?: string }[];
  coverage: StopCoverage;       // 最终终止能覆盖的范围；snapshot_visible 只覆盖快照见过的进程
  leftovers: { pid: number; startTime: string; exe?: string }[]; // 覆盖范围内仍存活或无法确认退出的进程
}
```

| `coverage` | 平台 | 含义 |
| --- | --- | --- |
| `job_object` | Windows | Job 内的所有进程 |
| `cgroup` | Linux（cgroup v2 可用） | scope 内的所有进程 |
| `snapshot_visible` | macOS；Linux 无 cgroup 或 `containment: "snapshot"` | 只覆盖快照见过的进程，`leftovers` 为空不证明没有残留 |

pi 的 `bash` 工具在 POSIX 上以 `detached` 方式启动每条命令（新会话、新进程组，依据：`dist/core/tools/bash.js`，1.5.0 第 65 行，1.6.0 第 77 行），只对 pi 自己的进程组发信号杀不到这些命令。pi 在 RPC 模式下收到 SIGTERM 或 SIGHUP 时会先终止它记录的命令进程树（依据：`dist/modes/rpc/rpc-mode.js`，1.5.0 第 276–283 行，1.6.0 第 287–305 行），但被 SIGKILL 时来不及清理。stdin 关闭后 pi 开始有序关闭；这期间收到 SIGTERM 时，pi 1.5.0 不等关闭完成就退出，1.5.1 起只有第二个信号才这样退出，单个 SIGTERM 不打断有序关闭。两种情况下 pi 都先终止记录的命令进程树。

### 停止步骤

调用方在调用 `stop` 之前，按自己的语义决定是否先发 `clear_queue`（见 pi `docs/rpc-commands.md` 的 `clear_queue`）。`stop` 的步骤如下，每一步写入 `StopReport.steps`：

| 步骤（`step`） | 平台 | 做法 |
| --- | --- | --- |
| `abort` | 全部 | 发 RPC `abort`，等待 `abortTimeoutMs`。进程已退出或仍停在 gate 时跳过（`ok: false`，`detail` 说明原因）。超时不中止停止流程。 |
| `closeInput`、`grace` | 全部 | 关闭 stdin，等待 `graceMs` 让 pi 自行退出 |
| `SIGTERM` | macOS、Linux | pi 仍在运行时，检查身份后向 pi 发 SIGTERM，让 pi 清理它记录的命令，等待 `termGraceMs`。pi 是宿主尚未回收的子进程，它的 PID 在这期间不会被复用 |
| 最终终止 | 按平台 | 见下面各节 |
| `verify` | 全部 | 在 2 秒内复查覆盖范围内的进程；pi 本身仍存活时也计入 `leftovers` |

`stop` 的并发调用和重复调用共享同一个结果。`StopOptions` 逐项取默认值，显式传 `undefined` 也用默认值；值必须是 0 到 2³¹−1 之间的有限毫秒数，否则以 `EINVAL` 拒绝，保证每一步的等待都有上限。

### Windows

- 启动：每个受管 pi 放进一个独立的 Job Object，设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`，不允许 breakaway。加入 Job 前再次核对进程身份。加入发生在 gate 等待放行期间，pi 尚未加载，所以不会有子进程在加入 Job 之前启动。
- 停止前先记录 Job 成员身份，在 `TerminateJobObject` 前再次列举。列举只提供候选 PID；首次登记与解析空创建时间占位时，内部原生入口 `jobProcessIdentity` 用一个固定进程句柄完成 `IsProcessInJob`、`GetProcessTimes` 和零超时等待。只登记仍属于本 Job 且尚未退出的对象；明确不存在、已退出或不属于本 Job 时不登记并消除该 PID 的未知占位，查询失败则保留空创建时间占位并写入 `steps`。列举后 PID 被无关进程复用时，其身份不会进入已知成员集合。最终终止使用 `TerminateJobObject`（`step` 为 `TerminateJobObject`）。随后在 2 秒内同时复查 Job 列表与已知身份。进程离开 Job 列表可能早于其进程对象进入已退出状态，因此已知身份只在 `processInfo` 确认不存在、僵尸或创建时间变化后移除；空列表本身不能证明这些身份已退出。成功确认时，使用方可立即用 `isSameProcess` 核对已知成员，无需另设退出等待。
- Job 列举或逐成员身份查询失败时继续核对其他成员，失败写入 `steps`；仍存活或无法确认退出的身份保留在 `leftovers`。Job 范围无法确认时加 `pid: 0`、`startTime: ""`、`exe: "Job Object <句柄>"` 哨兵。句柄在 `finally` 关闭，关闭失败也写入报告；重复 `stop()` 返回同一报告。
- Job 内的后代进程不论父进程是否已退出都在 Job 里，所以“pi 主进程先退出、孙进程还在”的情况同样能清理。
- Job 句柄不可继承，只由宿主持有。宿主（daemon 或 pane 服务端）退出或被强杀时句柄关闭，Job 内所有进程随之终止。

### Linux

有 cgroup v2 时默认把受管进程放进独立的 systemd scope（`containment: "auto"`）：

- 检测：第一次需要时检测一次并缓存结果。条件是 `/sys/fs/cgroup/cgroup.controllers` 存在，并且 `systemd-run --user --scope` 能实际运行一个命令并进入 `.scope`。这需要当前用户的 systemd 实例（用户已登录，或开启了 lingering），并且宿主进程的环境能连到这个实例（通常靠 `XDG_RUNTIME_DIR` 和 `DBUS_SESSION_BUS_ADDRESS`）。
- 启动：`systemd-run --user --scope --quiet --collect --unit=pi-hostkit-<runId>-<8 位十六进制随机数> -- node gate.js …`。`runId` 中 `[A-Za-z0-9_.-]` 以外的字符换成 `_`，最长 64 个字符。systemd-run 把自己移入 scope 后 exec node，PID 不变。宿主环境中的 `XDG_RUNTIME_DIR` 和 `DBUS_SESSION_BUS_ADDRESS` 会传给 systemd-run（`spec.env` 中同名变量优先），因此 pi 也能看到这两个变量。宿主等待进程进入 `<unit>.scope` 后，把 scope 目录记入 `ProcessIdentity.cgroup`。
- 最终终止：向 scope 的 `cgroup.kill` 写 `1`（`step` 为 `kill cgroup`），它作用于整棵子树。任意写入失败都记录错误并尝试有界的逐 PID 退路。写入报 `ENOENT`/`ENODEV` 时，只有 scope 目录确实已不存在才算已清空；目录仍在或查询失败时不能据此证明清空。内核早于 5.14 没有 `cgroup.kill` 时，逐个向 scope 及其子 cgroup 中的进程发 SIGKILL，每次发信号前确认该进程仍在这个 scope 里且身份一致。逐 PID 的身份查询、成员资格查询和信号错误分别记录，继续处理其余 PID，最多遍历 5 轮；人口或部分子树列举失败也不跳过可读成员。最终独立调用按身份核对的 pi SIGKILL，不依赖 scope 列举或人口查询成功。
- 复查：读 `cgroup.events` 的 `populated`，它反映整棵子树；为 0 或 scope 目录经查询确认已被回收才算清空。事件文件缺失但目录仍存在、目录查询失败、其他读取或解析错误均不算清空。共享的检查同样用于遗留写者恢复。
- `cgroup.procs`、子目录和逐 PID 的最终查询错误写入 `steps`，停止仍返回 `StopReport`，重复 `stop()` 返回同一份报告。部分列举失败时保留可读子树以及此前已知、未确认退出的身份，并追加 `pid: 0`、`startTime: ""`、`exe: "cgroup <目录>"` 表示 scope 中还有状态未知的残留。已列举 PID 查询失败时保留原身份；从未读到创建时间时以该 PID 和空 `startTime` 表示未知，不能据此发信号。人口不明或没有可列出的存活进程但 scope 未确认清空时也保留 scope 哨兵。scope 确认清空后仍单独核对 pi 是否退出。
- `containment: "snapshot"` 时不使用 scope，按快照模式处理。检测不通过（没有 cgroup v2、没有 `systemd-run` 或没有用户 systemd 实例）时同样退回快照模式。

### 快照模式

用于 macOS，以及没有 cgroup v2 或指定 `containment: "snapshot"` 的 Linux。进程表在 Linux 上读 `/proc`，在 macOS 上用原生模块调用 `sysctl(KERN_PROC_ALL)`。

- 记录内容：pi 的全部后代，以及与 pi 同一进程组（pgid 等于 pi 的 pid）的成员，按 PID 和创建时间记录。沿父子关系查找后代时，创建时间早于父进程的记录被跳过，以免把父 PID 被复用的进程误认为后代；Linux 上不同 boot_id 的记录也被跳过。
- 读完进程表后重新核对用来归属后代的每个父进程（以及 pi 本身）是否还是同一个进程，不是的就丢掉经由它找到的行。Linux 逐个读 `/proc`，读的过程中父进程可能退出、PID 被无关进程复用，它的子进程就会被误认为后代。
- 只在 pi 本身仍以记录的身份存活时添加记录。pi 退出后它的 PID（也就是进程组号）可能被无关进程复用，这时按 PID 或进程组号新找到的进程都不可信，只使用之前已经核对过的记录。
- 快照错误：进程表或父身份查询失败写入 `steps` 的 `snapshot` 失败项，包括运行期间和最后一次快照；不会静默吞掉。一个父分支无法确认时只丢弃依赖它的新行，独立确认的分支和已有记录继续用于清理。`verify` 只复查已记录目标，使用方仍要检查 `snapshot` 失败项，不能把空 `leftovers` 当作快照完整。
- 快照时机：收到 `tool_execution_start` 事件时立即快照，之后在有工具执行期间每 `snapshotIntervalMs`（默认 5000）一次，最后一个 `tool_execution_end` 后停止定时快照；`stop` 开始时、发 SIGTERM 前、最终 SIGKILL 前各再快照一次。pi 先退出、后代被系统收养后，仍能按记录找到它们。
- 最终终止（`step` 为 `SIGKILL descendants` 和 `SIGKILL pi group`）：
  1. 对每个仍存活（身份一致）的记录：若它当前所在的进程组不是 pi 的进程组，经由这个记录向该进程组发 SIGKILL；再向它本身发 SIGKILL。
  2. pi 或某个记录仍存活且当前就在 pi 的进程组里时，经由它向 pi 的进程组发 SIGKILL。
  3. 复查记录中的进程都已不在，仍存活或查询失败、无法确认退出的写进 `leftovers`。
- 每个目标的进程查询、进程组信号和单进程信号分别处理错误；某个后代报 `EPERM` 等错误时，继续处理其他后代，最后仍尝试 pi 的进程组。错误写入 `steps` 的 `snapshot cleanup` 项；无法确认退出不能当作已退出。
- 每次发信号前都重新检查身份（PID 和创建时间），进程组只经由一个身份一致、当前就在该组里的成员去发。该成员存在期间组号不会被复用。
- Linux 用 pidfd 发信号：先 `pidfd_open`，再核对身份，再 `pidfd_send_signal`。pidfd 固定指向打开时的进程，核对之后 PID 即使被复用，信号也不会发给新进程。发给进程组时，先核对成员身份，再打开组长（PID 等于组号、且当前在该组的进程）的 pidfd，然后重新核对该成员仍是同一进程且仍在这个组，最后以 `PIDFD_SIGNAL_PROCESS_GROUP`（Linux 6.9 起）经由组长的 pidfd 发送：这个标志按 pidfd 所指进程的 PID 寻址进程组，所以只能用组长的 pidfd。组长已退出或内核更早时，重新核对成员后退回 `kill(-pgid)`。没有 pidfd 的内核（5.3 之前）退回检查后 `kill`。macOS 没有 pidfd，检查后 `kill`（见“剩余风险”）。

### 停止遗留进程

`stopByIdentity` 供宿主停止一个没有 RPC 连接的进程，通常是上一个宿主实例留下的 pi（见“场景”中的“宿主被强杀”和“取得锁之后”）。没有 RPC 连接，所以不发 `abort`、不关闭 stdin，`abortTimeoutMs` 和 `graceMs` 不起作用。

- macOS、Linux：进程身份一致时检查后发 SIGTERM，等待 `termGraceMs`；然后按下面两种情况最终终止。
  - 记录中有 `cgroup`，路径形如 `/sys/fs/cgroup/…/pi-hostkit-<…>-<8 位十六进制>.scope`，目录存在或存在性无法查询：整体终止该 scope（与 `stop` 相同），即使 pi 本身已退出也终止，因为这个 scope 只装着这一次运行的进程。只有查询确认 `ENOENT`/`ENODEV` 时才按不存在退回快照；权限或 I/O 查询错误记录到报告并保留 cgroup 清理，持续无法确认时报告未知 scope。其他形式的 `cgroup` 路径（例如上级 slice）被忽略，按快照处理。`coverage` 为 `cgroup`。
  - 否则在 pi 仍存活时当场快照它的后代和进程组成员，按快照模式的步骤终止。没有运行期间的快照记录，覆盖范围只是此刻能看到的进程；pi 已退出时不按 PID 或进程组号查找任何进程。`coverage` 为 `snapshot_visible`。
- Windows：宿主退出时 Job 已终止受管进程，所以通常已无事可做。进程仍存活时，对 pi 及此刻快照中的后代逐个 `TerminateProcess`（终止前在打开的句柄上核对创建时间）。`coverage` 为 `snapshot_visible`。
- 身份不一致的进程不会收到任何信号；`steps` 中 `identity` 一步记录 `alive` 或 `gone`。

### 场景

| 场景 | 处理 |
| --- | --- |
| 正常停止 | 按“停止步骤” |
| pi 不响应 `abort` | `abortTimeoutMs` 到期后继续后面的步骤，`StopReport` 记录 abort 失败 |
| pi 主进程先退出，后代仍在 | Windows：Job 内仍可终止；Linux cgroup：scope 内仍可终止；快照模式：用运行期间的记录和当前快照清理 |
| 进程仍停在 gate | 跳过 `abort`，关闭 stdin 后 gate 以退出码 75 退出 |
| 宿主被强杀 | Windows：Job 关闭，受管进程随之终止。macOS、Linux：已放行的 pi 可能仍在运行（Linux 上仍在自己的 scope 里），停在 gate 的进程因 stdin 关闭而退出。宿主重启后读出持久化的 `ProcessIdentity`，对仍存活（身份一致）的进程调用 `stopByIdentity` 并确认退出后，才允许再次打开同一会话文件。另一个宿主先取得该文件的写锁时，按“取得锁之后”清理同一个进程 |
| 宿主所在机器重启 | 所有记录的进程身份都不再匹配，按“已退出”处理 |

## 锁

两种锁都由操作系统在持有进程退出时自动释放，不依赖锁文件是否被删除。不使用“排他创建锁文件 + 发现残留时改名”的方案：判断残留和改名之间存在 ABA 竞态，两个进程可能同时认为自己拿到了锁。

```ts
export function acquireInstanceLock(name: string, scopeDir: string): Promise<HeldLock | null>; // null：已被占用

export function acquireSessionWriterLock(sessionFile: string, host: LockHost): Promise<SessionWriterLock | SessionLockBusy>;
export function isSessionWriterLock(value: SessionWriterLock | SessionLockBusy): value is SessionWriterLock;
export function probeSessionWriterLock(sessionFile: string): Promise<{ held: boolean; record?: SessionLockRecord }>;
export function sessionLocksDir(): string; // ~/.pi/hostkit/locks

export interface HeldLock { release(): Promise<void> }
export interface SessionLockBusy { heldBy?: SessionLockRecord }

export interface LockHost {
  app: "pi-pane" | "pi-agora";      // 只用于显示持有者，不影响协议
  identity: ProcessIdentity;        // 持锁的宿主进程，见 currentProcessIdentity
}

export interface RecoverOptions extends StopOptions {
  assumeNoWriter?: boolean;         // 只在用户确认没有遗留 pi 后使用，见“取得锁之后”
}

export interface SessionWriterLock extends HeldLock {
  readonly sessionFile: string;                       // 规范化后的会话文件路径
  readonly previous?: SessionLockRecord;              // 取得锁时读到的上一份记录
  readonly recoveryReports: readonly StopReport[];    // recoverPreviousWriter 停止遗留写者的报告
  release(opts?: { writerSwitchedAway?: boolean }): Promise<void>;
  recoverPreviousWriter(opts?: RecoverOptions): Promise<"none" | "stopped" | "failed">;
  update(patch: Partial<Pick<SessionLockRecord, "writer" | "state">>): Promise<void>;
  spawnWriter(spec: Omit<SpawnSpec, "startHeld">): Promise<ManagedProcess>;
}

/** 与锁放在一起的共享记录，两个宿主都读写同一格式 */
export interface SessionLockRecord {
  version: 1;
  sessionFile: string;              // 规范化后的会话文件路径
  host: LockHost;                   // 当前（或最后一个）持锁宿主
  writer?: ProcessIdentity;         // 实际写这个文件的 pi 进程；尚未拉起时为空
  state: "starting" | "running" | "stopping" | "released";
  updatedAt: string;                // ISO 8601
}
```

### 实现

| 平台 | 实现 |
| --- | --- |
| Windows | 命名 mutex，名称见下文。持有进程退出后 mutex 变为 abandoned，下一个获取者得到所有权（`WAIT_ABANDONED` 视为取得锁）。mutex 的所有权属于线程，线程退出时就会变为 abandoned，所以只能在主线程上获取和释放；在 Worker 线程调用时抛出 `EHOSTKIT_THREAD`。 |
| macOS、Linux | 打开（必要时以 `0600` 创建）锁文件，`flock(LOCK_EX \| LOCK_NB)`，文件描述符由宿主进程持有（`O_CLOEXEC`，不传给子进程）。锁文件永不删除：删除会让两个进程分别锁住新旧两个文件。 |

- Windows 的名称为 `Global\pi-hostkit-v1-<当前用户 SID>-<purpose>-<sha256>`。`Global\` 让同一个用户的不同登录会话互斥；SID 将不同系统用户隔离，避免它们互相占用名称。创建时原子设置仅当前用户完全控制的受保护 DACL，并显式指定当前用户为所有者；打开后在同一句柄上核对所有者。所有者不是当前用户或无法查询时拒绝（fail closed），不会视为取得锁。现存对象的 DACL 不被重设。
- 获取都不等待：已被占用时立即返回。
- 原生释放失败后，内核资源是否仍可安全操作属于未知；锁对象进入内部终止状态，禁止后续恢复、更新记录或启动写者；进程内 held key 保留，后续释放返回同一个错误，不重放可能已关闭或复用的描述符/句柄。仅记录提交失败仍可安全重试释放。该保守占用直到宿主退出才清除。
- 同一进程内重复获取同一把锁视为已被占用，与 `flock` 在不同打开文件描述之间互斥的语义一致；Windows 的 mutex 本身允许同一线程重复获取，由 pi-hostkit 在进程内拒绝。这项检查只在同一份 pi-hostkit 模块内有效：一个进程加载了两份 pi-hostkit 时，Windows 上两份可以重复取得同一把锁。宿主进程只应加载一份。

### 单实例锁

- 用于 agora daemon 和 pane 服务端，`scopeDir` 为各自的数据目录或其子目录。
- `name` 限 `[A-Za-z0-9._-]{1,64}`，否则抛出 `EINVAL`。`scopeDir` 不存在时创建，并检查在本地磁盘上。
- POSIX 锁文件：`<scopeDir 的真实路径>/<name>.lock`。
- Windows mutex：`Global\pi-hostkit-v1-<当前用户 SID>-instance-<sha256("instance\n" + comparisonKey(scopeDir 的真实路径) + "\n" + name)>`。
- 拿到锁后，使用方才写自己的发现信息文件（如 agora 的 `run/daemon.json`）。发现信息只用于找到对方，不作为互斥依据。

### 会话写锁

同一个 pi 会话文件同一时间只能有一个托管写者。pi-pane 和 pi-agora 使用同一协议，所以两者不会同时托管同一个会话。

- 锁目录：`~/.pi/hostkit/locks`（`sessionLocksDir()`，三个平台相同）。每次获取或探测时用 `ensurePrivateDir` 创建或收紧它，并检查在本地磁盘上。
- 会话文件也必须在本地磁盘上，`acquireSessionWriterLock` 检查它（不存在时检查最深的已存在祖先），否则抛出 `EHOSTKIT_REMOTE_FS`。锁只在一台机器内互斥；网络文件系统上的会话可能被另一台机器上的宿主用它自己的锁目录同时打开。
- 会话 key：`k = sha256(comparisonKey(会话文件的真实路径))` 的十六进制。会话文件不存在时，取最深的已存在祖先的真实路径，再接上其余部分（`realPathOrPending`，见“路径规范化”）。
- POSIX 锁文件：`<锁目录>/session-<k>.lock`。
- Windows mutex：`Global\pi-hostkit-v1-<当前用户 SID>-session-<sha256("session\n" + k)>`。
- 共享记录：`<锁目录>/session-<k>.json`（三个平台都有；Windows 上锁本身是 mutex，目录里只有记录）。
- 持锁方是宿主进程（daemon 或 pane 服务端），不是 pi。
- `probeSessionWriterLock` 尝试获取后立即释放，用于显示“由谁托管”，不保留锁。

#### 共享记录

记录是恢复协议的一部分：它告诉下一个持锁方，上一个写者是哪个 pi 进程、停在什么状态。

- 只有持锁方写记录。写法为写同目录的临时文件（`0600`，排他创建）后改名替换；Windows 上目标文件正被其他进程短暂打开时，改名最多重试 20 次、每次间隔 25 毫秒。
- 内容为 `SessionLockRecord` 的 JSON。记录中路径的比较或文件系统探测抛错也视为损坏（例如包含 NUL 的路径）；不会让原生锁或进程内 held key 泄漏。取得内核锁后发生其他异常时释放原生锁；探测在 `finally` 释放临时取得的锁。以下任一情况视为记录损坏：无法读取、不是合法 JSON、`version` 不是 1、`state` 不是四个取值之一、`sessionFile` 的 key 与这把锁不符、`host.app` 不是 `pi-pane` 或 `pi-agora`、`host.identity` 或 `writer` 不是完整的进程身份（正整数 `pid`、非空 `startTime`、字符串 `runId` 和 `instanceId`）、`updatedAt` 不是字符串。
- 持锁方依次写入：`recoverPreviousWriter` 成功后 `starting`（不带 `writer`）；pi 拉起后、加载前写入 `writer` 并改为 `running`（`spawnWriter` 自动完成）；停止时 `stopping`；确认 pi 已退出后调用 `release()`，写 `released` 并释放锁。会话写锁只约束 pi 对会话文件的写入，pi 已退出但后代仍在时允许释放；使用方根据 `StopReport` 报告后代残留。`snapshot_visible` 加上空的 `leftovers` 也不能证明整棵进程树一个都没剩。
- `release()` 由 hostkit 核对记录里的 `writer`：无写者或 `isSameProcess` 确认已退出时才允许释放；写者仍在或核对失败时抛出 `EHOSTKIT_LOCK_STATE`，锁与记录不变。`release({ writerSwitchedAway: true })` 由调用方确认写者已切走，跳过退出核对，用于下节定义的进程内切换。
- 本宿主恢复成功后，两种释放都先写 `released`，写成功后才释放内核锁并改内存状态；写失败时锁、记录与内存状态不变，可以重试。不提供写失败后强制释放的路径。尚未恢复的锁释放时不改旧记录；恢复返回 `failed` 或抛错时自动释放，记录保持原样。
- 宿主崩溃时不会写 `released`，记录停在最后一个状态，供下一个持锁方恢复。

#### 取得锁的时机

pi 在打开已有会话文件时就可能改写它：文件为空时写入会话头，旧格式时迁移后整体重写（依据：`dist/core/session-manager.js` 的 `_setSessionFile`、`_loadEntries`）。进程内切换会话时，这一步发生在旧会话的 `session_shutdown` 之前（依据：`dist/core/agent-session-runtime.js:128–143`）。所以写锁必须在 pi 打开文件之前取得：

| 情况 | 取锁时机 | 失败时 |
| --- | --- | --- |
| ① 拉起 pi 打开已有文件（`--session <文件>`） | 宿主在拉起 pi 之前 | 不拉起，告诉使用方“已被 <host> 托管” |
| ② 拉起 pi 新建会话 | 宿主预先分配一个确定的路径（会话目录下的新文件名），取得该路径的锁后用 `--session <该路径>` 拉起。路径含 `/` 或以 `.jsonl` 结尾时，pi 把参数当作路径；文件不存在时 pi 新建会话并沿用这个路径（依据：`dist/main.js` 的 `resolveSessionPath`、`dist/core/session-manager.js` 的 `_setSessionFile` 的 else 分支）。不用 `--session-id` 让 pi 自己生成路径 | 换一个路径重试 |
| ③ 进程内切换到已有会话（RPC `switch_session`，或扩展调用 `switchSession`，即 `reason = "resume"`） | 宿主自己发 RPC 时，在发送之前取得目标文件的锁；由扩展发起时，宿主放在 pi 里的桥接扩展在 `session_before_switch`（带 `targetSessionFile`）里同步请求宿主取锁 | 桥接扩展返回 `{ cancel: true }`，切换不发生 |
| ④ 进程内新建或分叉（RPC `new_session`、`fork`、`clone`，或扩展调用 `newSession`、`fork`） | 新文件的路径由 pi 生成（会话目录下的 `<时间>_<新会话 id>.jsonl`），`session_before_switch`（`reason = "new"`）和 `session_before_fork` 都不带这个路径；最早在 `session_shutdown` 的 `targetSessionFile` 里出现。宿主（经桥接扩展）在 `session_shutdown` 时取得新路径的锁 | 见下文 |
| ⑤ 宿主在自己进程内预先建文件，再拉起 pi 打开它（如 pi-pane 只读视图的“Fork 为新会话”用 `SessionManager.forkFrom()` 复制出新文件，依据：`dist/core/session-manager.js` 的 `forkFrom`。`forkFrom()` 会改动源文件（见 earendil-works/pi#11867），所以 pi-pane 对源文件的临时副本调用它，并在取锁前把新文件会话头的 `parentSession` 修正为原始源文件路径，细节见 pi-pane [`docs/architecture.md` 的“拉起”](https://github.com/PosvdM/pi-pane/blob/main/docs/architecture.md#拉起)） | 先写后锁：`forkFrom` 以新生成的会话 id 命名并用排他方式创建新文件，宿主在它返回后取得新文件的锁，再按①拉起 pi。理由同④中带叶子的 fork：新文件名是新生成的，其他宿主不会预先持有它的锁 | 不拉起，删除刚建的文件或保留并告诉使用方 |

关于④：

- `new` 和不带叶子的 `fork`：新文件要等会话里出现第一条 user 或 assistant 消息才写入（依据：`dist/core/session-manager.js` 的 `_persist`、`_hasConversation`），这发生在新会话的 `session_start` 之后，所以在 `session_shutdown` 时取锁仍早于第一次写入。
- 带叶子的 `fork` 和 `clone`：分支上已有对话时，pi 在 `session_shutdown` 之前就写出新文件（依据：`dist/core/session-manager.js` 的 `createBranchedSession`、`dist/core/agent-session-runtime.js` 的 `fork`），宿主只能在写入之后取锁。新文件名带新生成的会话 id，其他宿主不会预先持有它的锁，所以实际不会冲突。
- 取锁失败时（理论上只有路径冲突），新会话已经无法取消。宿主停止向该进程发送任何输入，终止该进程（按“进程树终止”），把会话标为中断并告诉使用方。不论切换由宿主的 RPC 还是扩展命令发起，处理都一样。

切换成功后，旧文件的锁在新会话的 `session_start` 之后用 `release({ writerSwitchedAway: true })` 释放（记录写为 `released`），不必等 pi 退出：`session_start` 之前 pi 已对旧实例发出 `session_shutdown` 并拆除旧运行时，不会再写旧文件。切换失败时（没有等到新会话的 `session_start`，且 RPC `get_state` 的 `sessionFile` 仍是旧文件），宿主释放已取得的目标锁。agora 的协作会话禁止会话替换：daemon 不发这几种 RPC，agora 扩展注册 `session_before_switch` 和 `session_before_fork`，一律返回 `{ cancel: true }`。pi 只要有一个处理器返回取消，就不再执行后面的处理器并取消替换（依据：`dist/core/extensions/runner.js:813–825`），所以 implement 档位按白名单加载的其他扩展也无法发起替换。

宿主与桥接扩展还要遵守：

- **`session_start` 幂等**：RPC 替换会话（new、resume、fork、clone）时，runtimeHost 替换完成后和 RPC 自身重新绑定时各触发一次 `session_start`（依据：`dist/modes/rpc/rpc-mode.js` 与 `dist/core/agent-session-runtime.js`）。宿主及桥接扩展必须对 `session_start` 做幂等处理（复用同一个就绪 Promise，每个实例只绑定一次监听）。
- **启动阶段的退出码**：ticket 被抢先兑换、ticket 失效或扩展加载失败时，pi 会在响应 `get_state` 之前以退出码 1 退出。宿主遇到启动阶段的退出码 1，按 ticket 或扩展启动故障处理，记下诊断（`stderrTail()`），不自动重试。退出码 75 表示进程停在 gate 时被拒绝放行，pi 没有加载。

#### 取得锁之后

锁被释放只说明上一个**宿主**已经退出或放手，不说明它的 pi 已经退出（POSIX 上宿主被强杀时 pi 可能仍在运行）。任何宿主取得会话写锁后、启动新写者之前，都要调用 `recoverPreviousWriter`。它按以下步骤判断：

1. 记录损坏（见“共享记录”）→ `failed`。
2. 没有记录，或 `state = "released"` → `none`，没有遗留写者。
3. 有 `writer` → 用 `isSameProcess` 判断。已退出，且（Linux）它记录的 scope 里也没有进程 → `none`。否则调用 `stopByIdentity` 停止整棵进程树（pi 已退出时也会清空它自己的 scope），然后检查：`StopReport.leftovers` 为空、`writer` 已退出、scope 已清空 → `stopped`；否则 `failed`。
4. 状态不是 `released` 且没有 `writer`（上一个宿主在拉起 pi 和写入记录之间退出）→ 在进程表里查找候选进程。候选必须同时满足：
   - 命令行的第一或第二个参数是 pi-hostkit 的 gate（绝对路径、文件名 `gate.js`，同一目录下有 `gate-protocol.js`），其后是 pi 的入口和 pi 参数；
   - 按 pi 自己的参数规则（见下文“pi 参数规则”），pi 会以 RPC 模式把 `--session` 给出的路径作为会话文件打开，且这个路径规范化后与该会话文件相同。

   Windows 用 `NtQueryInformationProcess` 读出命令行，再用 `CommandLineToArgvW` 拆成参数；macOS 和 Linux 直接读参数。`--session` 的值的含义取决于那个进程时（相对路径、`~` 开头、Windows 上没有盘符的 `\…` 或 Git Bash 形式的 `/c/…`），无法得知它的工作目录和环境，视为“无法判断”，不代入宿主自己的目录和环境。找到的候选按第 3 步停止。识别 gate 时，旁边 `gate-protocol.js` 的存在性查询失败也属于无法判断，不能因另一个候选已停止而忽略。**没找到，或有无法判断的进程，都不能排除遗留写者**，返回 `failed`。

结果的处理：

- `none` 或 `stopped`：把记录改写为本宿主的 `starting`（不带 `writer`）。之后才能调用 `update` 和 `spawnWriter`；在此之前调用它们抛出 `EHOSTKIT_LOCK_STATE`。`recoverPreviousWriter` 每把锁只能调用一次。
- `failed`：锁被自动释放，记录保持原样，不拉起新写者。使用方告诉用户“上一个写者状态不明”，用户人工确认没有遗留的 pi 进程后，使用方重新取锁并以 `assumeNoWriter: true` 调用，此时第 1 步和第 4 步中无法判断的部分按 `none` 处理（agora 中这是用户级操作）。找到的候选仍会被停止，停止失败仍是 `failed`。
- 前置写者身份或 scope 人口查询未知时，仍先调用 `stopByIdentity` 按身份及 owned scope 独立尝试清理，再抛出原查询错误，不把后续清理完成误报为恢复成功。停止返回的报告保存在 `recoveryReports`，并通过原错误的标准 `cause` 交给调用方；停止自身拒绝时 `cause` 保留该清理错误。原错误已有 `cause` 时用聚合上下文同时保留，错误不可扩展时以保留原错误和错误码的聚合错误包装。不增加公开类型或错误码。
- 恢复过程中抛出错误（例如进程表无法读取，或写入 `starting` 记录失败）时，锁同样被释放，旧记录保持原样，错误抛给调用方。
- 停止遗留写者产生的 `StopReport` 保存在 `recoveryReports` 里。

同一把锁上的 `recoverPreviousWriter`、`update`、`spawnWriter`、`release` 按调用顺序逐个执行，后一个等前一个完成。所以在恢复进行中调用 `release()`，释放会排在恢复之后，恢复不会在锁已释放后再写记录；`release()` 之后其他操作抛出 `EHOSTKIT_LOCK_STATE`。`update` 不接受 `state: "released"`（用 `release()`），`writer` 必须是完整的进程身份；值为 `undefined` 的字段保持不变。

恢复成功后，用 `spawnWriter` 拉起新写者。它按协议顺序执行：以 `startHeld` 启动（停在 gate）→ `update({ writer, state: "running" })` → `release()`。所以 pi 加载、打开会话文件之前，它的身份已经在记录里。写记录失败时停止该进程并抛出错误。

- 按 pi 自己的参数规则，`spec.argv`（`[cliEntry, ...pi 参数]`）必须让 pi 以 RPC 模式打开这把锁的会话文件，并且不带 `--continue`、`--resume`、`--session-id`、`--print` 等会另选会话的选项，否则抛出 `EINVAL`。
- `--session` 的值必须是不依赖 pi 的环境和工作目录的绝对路径：POSIX 上以 `/` 开头，Windows 上带盘符（`C:\…`、`C:/…`）或是服务器名和共享名都不为空的 UNC 路径（`\\server\share\…`）。`~`、相对路径、Windows 上没有盘符的路径都被拒绝：pi 按自己的 `HOME`（`spec.env`）、工作目录（`spec.cwd`）或当前盘解析它们，与宿主校验时看到的可能不是同一个文件。

#### pi 参数规则

判断“pi 实际打开哪个会话文件”时，不能只在参数里找字符串：`--` 之后的参数都是消息，`--session=…` 和 `--mode=rpc` 在 pi 1.5.0 里只是未知选项，很多选项会吃掉下一个参数。`src/piargs.ts` 按 pi `main` 的顺序处理参数，分两套规则（`PiArgRules`）：`"1.7"` 规则先照搬 pi 1.7.0 的 `applyAgentDirArg`（`dist/cli/agent-dir-arg.js`），取走 `--` 之前每个 `--agent-dir` 和紧随其后的一个参数，不管那个参数是否以 `-` 或 `@` 开头，缺值或值为空字符串时按 pi 报错退出处理；`"1.5"` 规则（pi 1.5.x、1.6.x）没有这一步。两套规则都再对剩下的参数照搬 pi 1.5.0 `parseArgs`（`dist/cli/args.js`）的规则，包括 `--tools` 的写法检查（`getToolListError`）；最后按 `main` 和 `createSessionManager`（`dist/main.js`）在打开会话之前的退出条件判断。pi 以 `--session` 的路径为会话文件，需要同时满足：没有解析错误；不是 `--version`、`--export`；RPC 模式；RPC 模式下没有 `@file` 参数；没有 `--fork`；`--session-id` 不与 `--session` 同时出现；没有 `--no-session`、`--help`、`--list-models`；`--session` 的值像路径（含 `/` 或 `\`，或以 `.jsonl` 结尾；否则 pi 把它当会话 id）。`checkPiRules` 用差分向量把这套规则与所装 pi 逐项比对，见“pi 版本”。

pi 1.5.x 和 1.6.x 把 `--agent-dir` 当作未知选项，它只在下一个参数不以 `-` 或 `@` 开头时取走那个参数。同一组参数在两套规则下可能指向不同的会话：例如 `--session A --agent-dir --session B`，pi 1.7 把第二个 `--session` 当作 `--agent-dir` 的值，打开 A；pi 1.5、1.6 打开 B。从命令行判断会话文件时不知道 pi 的版本（`cliEntry` 所在的包可能已原地升级），所以结论要对两套规则都成立：

- `spawnWriter`：两套规则下都必须打开这把锁的会话文件、都没有另选会话的选项，否则抛出 `EINVAL`。
- 恢复时按命令行查找写者：任一套规则下是这个会话文件的写者，就是候选；否则任一套规则下无法判断，就算无法判断。

pane 和 agora 不传 `--agent-dir`。
- 同一把锁一次只能有一个经 `spawnWriter` 拉起、仍在运行的写者；前一个退出之前再次调用抛出 `EHOSTKIT_LOCK_STATE`。

第 4 步只在宿主在“拉起 pi”和“写入 `writer`”之间退出时出现。配合启动门闩，这个窗口里的 pi 还停在 gate，宿主退出后 gate 读到 stdin 结束而自行退出，不会加载 pi。下一个持锁方查找时，gate 进程通常已经退出，结果是 `failed`，需要用户确认后以 `assumeNoWriter` 继续；仍停在 gate 的进程按命令行能找到并停止。pi 加载后会设置 `process.title`，在 macOS 和 Linux 上这会覆盖进程的命令行，所以第 4 步实际只能找到仍停在 gate 的进程；不按协议放行、又没有记录的 pi 找不到，结果仍是 `failed`（fail closed）。只认 pi-hostkit 的 gate 并精确比较 `--session`，是为了不停止无关的进程：例如恢复 `a.jsonl` 时，打开 `a.jsonl.bak` 的进程，或参数里碰巧带有这个路径的其他程序。

这样不论上一个写者属于 pi-pane 还是 pi-agora，新持锁方都会先清理它。

#### 外部写者与协议版本

- 终端里直接运行的 pi 不参与这个协议，pi-hostkit 无法发现它。如何处理这种外部写者由使用方决定（pi-pane 见其 `docs/architecture.md`）。
- 协议版本体现在名称中（`v1`）。pane 和 agora 共用本协议，Windows Global/SID 名称和释放语义使用 `v1`。改变锁文件或 mutex 的名称和位置、会话 key 的算法、共享记录的格式或语义，都属于不兼容修改，pane 和 agora 必须同时升级。

## 密钥目录权限

```ts
export function ensurePrivateDir(dir: string): Promise<void>;                      // 创建或收紧，失败时抛出 EHOSTKIT_NOT_PRIVATE
export function writePrivateFile(file: string, data: Uint8Array): Promise<void>; // 排他创建，仅当前用户可读写
export function checkPrivate(path: string): Promise<{ ok: boolean; problem?: string }>;
```

| 平台 | 做法 |
| --- | --- |
| Windows | 原生调用 `SetNamedSecurityInfoW` 设置受保护的 DACL（不继承上级目录的权限），其中只有一项：当前用户 SID 完全控制；目录的这一项可继承到子目录和文件。用 SID，不依赖本地化的账户名，也不调用 `icacls`。 |
| macOS | 目录 `0700`、文件 `0600`，并且没有扩展 ACL。扩展 ACL 可以在权限位之外给其他用户授权，`chmod` 不会清除它。 |
| Linux | 目录 `0700`、文件 `0600`。POSIX ACL 不需要另外检查：组权限位为 0 时 ACL 的 mask 为 0，命名用户和组的条目不生效。 |

- `ensurePrivateDir`：创建目录（含缺失的上级目录）。已存在时：POSIX 上属主必须是当前用户，权限宽于 `0700` 时收紧为 `0700`，macOS 上清除扩展 ACL；Windows 上重新设置 DACL。路径是符号链接或不是目录时抛出。最后用 `checkPrivate` 复查，不满足时抛出 `EHOSTKIT_NOT_PRIVATE`。
- `writePrivateFile`：父目录必须已经私密（`checkPrivate` 通过），否则抛出 `EHOSTKIT_NOT_PRIVATE`。文件排他创建（已存在时以 `EEXIST` 失败）：Windows 上由原生 `createPrivateFile` 以带受保护 DACL（只有当前用户）的安全描述符调用 `CreateFileW(CREATE_NEW)`，权限在创建的同一步生效，没有别人能打开它的间隙（只靠私密的父目录不够：拥有“绕过遍历检查”特权的用户可以不经父目录的检查直接打开文件，而事后收紧权限撤销不了别人已经拿到的句柄）；POSIX 上以 `0600` 创建，macOS 上再清除扩展 ACL（父目录没有可继承的 ACL）。然后写入数据并 `fsync`。失败时删除该文件。最后用 `checkPrivate` 复查。
- `checkPrivate` 的条件：
  - POSIX：不是符号链接；属主是当前用户；目录权限不宽于 `0700`、文件不宽于 `0600`；macOS 上没有扩展 ACL。
  - Windows：不是符号链接；DACL 存在且受保护；allow 项只有当前用户 SID；属主是当前用户、Administrators（`S-1-5-32-544`）或 SYSTEM（`S-1-5-18`）。后两者本来就能读所有文件，以管理员身份创建的文件属主是 Administrators。

这一层只防其他操作系统用户。与用户同为一个系统用户的进程（包括 Agent 启动的命令）仍能读这些文件，相应的安全设计见 pi-agora 的 [`docs/security.md`](https://github.com/PosvdM/pi-agora/blob/main/docs/security.md)。

## 路径规范化

用于路径校验（agora 的受保护目录、只读根目录）、会话写锁的 key、会话文件的比较。

```ts
export function canonicalPath(input: string, cwd: string, mode: "read" | "write"): Promise<string>;
export function canonicalPathSync(input: string, cwd: string, mode: "read" | "write"): string;
export function resolveToolPath(input: string, cwd: string): string;      // pi 的 resolveToCwd，不访问文件系统
export function resolveReadToolPath(input: string, cwd: string): string;  // pi 的 resolveReadPathAsync（read 工具用）
export function normalizeWindowsShellPath(filePath: string): string;      // /c/...、/mnt/c/... → C:\...
export function realPathOrPending(target: string): string;
export function comparisonKey(canonical: string): string;
export function isWithin(root: string, target: string): boolean;     // target 是 root 或在其下
export function isAncestorOf(dir: string, target: string): boolean;  // dir 是 target 的祖先（或相同）
```

这些函数也从子路径 `pi-hostkit/paths` 导出，该入口不加载原生模块。

`canonicalPath` 的步骤：

1. **与 pi 解析工具路径的规则一致**，确保校验的是 pi 实际会打开的文件（`resolveToolPath`）：把 Unicode 空格（`U+00A0`、`U+2000–U+200A`、`U+202F`、`U+205F`、`U+3000`）换成普通空格，去掉开头的一个 `@`；Windows 上把 Git Bash、MSYS、Cygwin、WSL 形式的盘符路径（`/c/...`、`/mnt/c/...`、`/cygdrive/c/...`）转成 `C:\...`；展开 `~`；`file://` URL 转路径；再相对 `cwd` 解析（依据：`dist/utils/paths.js` 的 `normalizePath`、`resolvePath`，`dist/core/tools/path-utils.js` 的 `resolveToCwd`）。
2. `mode = "read"` 时还按 pi 的 `resolveReadPathAsync`（`read` 工具调用的函数，与同步的 `resolveReadPath` 规则相同）依次尝试 macOS 截图名的窄不换行空格变体、NFD 变体、弯引号变体及 NFD 加弯引号变体，取第一个存在的文件（`resolveReadToolPath`，依据：`dist/core/tools/path-utils.js`）。
3. **真实路径**（`realPathOrPending`）：`fs.realpathSync.native` 解析符号链接和 Windows junction。目标不存在时（如 `write` 新文件），对最深的已存在祖先取真实路径，再拼上其余部分。悬空的符号链接被跟随到它指向的位置，即写入实际创建文件的位置；超过 40 层链接时抛出 `ELOOP`。首次真实路径查询报 `ENOENT` 后，若 `lstat` 发现目标已经存在且不是符号链接，则再执行一次真实路径查询，以处理并发创建；该次查询失败时原样传播其错误，不合成 `ENOTDIR`，也不无限重试。比较路径前两方都必须是真实路径（macOS 上同一个临时目录可能表现为 `/private/var` 或 `/var`）。
4. **比较键**（`comparisonKey`）：
   - Windows：分隔符统一为 `\`，去掉 `\\?\` 前缀（`\\?\UNC\` 转为 `\\`），折叠大小写（与 pi 的 `getPathComparisonKey` 一致，忽略 NTFS 按目录开启的大小写敏感）。
   - macOS：先证实路径所在卷不区分大小写，再转为 NFC 并折叠大小写。大小写敏感或无法探测时抛出 `EHOSTKIT_CASE_SENSITIVE_FS`，不进行包含判断或生成锁 key。默认 APFS 上的比较行为不变。
   - Linux：不变。

`isWithin` 和 `isAncestorOf` 比较两个真实路径的比较键，按路径分隔符判断，`/a/bc` 不在 `/a/b` 之下。

macOS 的探测只使用 JavaScript 的 `stat`、`readdir`、`lstat`：定位最近的已存在祖先及其真实目录，在同一设备上寻找带 ASCII 字母且没有另一种真实拼写的目录项，改变一个字母的大小写后对比 `dev` 和 `ino`。同一 inode 证明大小写别名相同；别名不存在或不同则视为敏感。目录项不能来自其他挂载设备；向上寻找时不跨设备，文件级挂载也不借用父目录的结论。权限错误、零 inode、只有数字或两种真实拼写等导致无法证明时拒绝，不写探测文件、不缓存设备结论。`canonicalPath` 和 `comparisonKey` 都执行检查，所以允许的根目录、目标文件和会话锁 key 都受约束；路径两边分别检查。这个入口不加载原生模块。

pi 1.5.0 的 `dist/utils/paths.js#getPathComparisonKey` 只在 Windows 折叠大小写，在 macOS 保留拼写；工具路径解析和读文件变体仍按 pi 的实际规则执行。hostkit 的 macOS NFC/大小写比较用于锁和访问范围校验，是额外的平台约束；因此明确拒绝大小写敏感卷，而不声称 pi 本身不支持这种卷。

pi 的这些函数位于内部模块，不在包的公开导出里，所以 pi-hostkit 自行实现同样的规则。`checkPiRules` 在子进程中用所装 pi 公开的工具工厂在沙箱里实际执行文件类工具，核对它们访问的文件与这些规则的预测一致，见“pi 版本”；测试另把这些函数与 pi 的内部函数做函数级比对。

## 平台差异汇总

| 能力 | Windows | macOS | Linux |
| --- | --- | --- | --- |
| 启动门闩 | gate 等待期间加入 Job | gate | gate（cgroup 模式下在 systemd scope 内） |
| 进程树终止 | Job Object（`job_object`） | 进程组 + 进程表快照（`snapshot_visible`） | cgroup v2 scope（`cgroup`）；不可用时同 macOS |
| 宿主被强杀后 | 受管进程随 Job 终止 | 已放行的 pi 可能存活，重启后按身份停止 | 同 macOS（pi 仍在自己的 scope 里） |
| 单实例锁、会话写锁 | 命名 mutex | `flock` | `flock` |
| 进程表与创建时间 | `NtQuerySystemInformation` | `sysctl(KERN_PROC)` | boot_id + `/proc/<pid>/stat` 第 22 字段 |
| 发信号 | `TerminateProcess`（已核对身份的句柄） | 检查身份后 `kill` | pidfd |
| 读取命令行 | `NtQueryInformationProcess` + `CommandLineToArgvW` | `KERN_PROCARGS2` | `/proc/<pid>/cmdline` |
| 密钥权限 | 受保护 DACL | `0700/0600`，无扩展 ACL | `0700/0600` |
| 本地磁盘检查 | 驱动器类型、UNC | `MNT_LOCAL` | `statfs` 魔数 |
| 路径比较 | 折叠大小写、统一分隔符 | 证实卷不区分大小写后折叠大小写、NFC，否则拒绝 | 原样 |

## 验证状态

### 自动测试覆盖

CI（`.github/workflows/ci.yml`）在 ubuntu-latest（cgroup 模式和快照模式各一次）、macos-latest、windows-latest 上，分别用已测名单 `pi-tested.json` 中最旧和最新的 pi 版本运行全部测试；定时任务每天再用 npm 上的最新正式版运行一次。测试用本地假 provider（`test/fixtures/fake-provider.ts`）驱动真实的 pi 进程，不联网。覆盖：

- **锁**：单实例锁在同一进程内重复获取被拒、持有进程被强杀后由操作系统释放；会话写锁的获取、记录、占用结果和释放；`recoverPreviousWriter` 之前 `update` 被拒；恢复与释放并发时按调用顺序执行、释放后不能再拉起写者；`spawnWriter` 按 pi 的参数规则校验（`--` 之后的 `--session`、`--session=…`、带 `--continue` 都被拒）并限制同时一个写者。
- **pi 参数规则**：`checkPiRules` 把 `parsePiArgs` 与所装 pi 的 `applyAgentDirArg`（1.7.0 起）和 `parseArgs` 差分比对，覆盖 `--agent-dir` 的各种写法（1.7.0 之前按未知选项比对）、`--`、取值选项吃掉下一个参数、未知选项、`-p`、`--list-models`、`--tools` 写法错误、`@file` 等情况；依赖 pi 环境的路径（相对、`~`、Windows 无盘符）判为无法判断，`spawnWriter` 拒绝它们。两套规则下指向不同会话的参数，`spawnWriter` 拒绝；恢复时只要有一套规则指向本会话，就找到并停止该 gate。
- **跨宿主恢复**：宿主进程用 `spawnWriter` 拉起 pi 后被强杀，另一个宿主取锁并停止遗留写者（用例以 pi-pane 为前者、pi-agora 为后者；`app` 字段只是标签，两个方向走同一代码路径）。Windows 上 pi 随 Job 终止，结果为 `none` 或 `stopped`（Job 结束可能略晚于 mutex 被释放）。
- **fail closed**：部分进程表仍清理可读的候选写者，之后汇总枚举和停止错误；宿主在 pi 停在 gate 时被杀，gate 自行退出，下一个持锁方得到 `failed`，`assumeNoWriter` 后为 `none`；仍停在 gate 的未记录进程按命令行找到并停止；打开 `<会话>.bak` 的 gate、`--session <会话>` 出现在 `--` 之后（只是消息）的 gate、`--session` 为相对路径的 gate 都不被停止，结果为 `failed`；不按协议放行的未记录 pi 无法排除时返回 `failed`；记录不是合法 JSON 或内容不完整时返回 `failed` 且记录不变。
- **启动门闩**：小于放行行的发送限额在 spawn 前被拒；从不读取 stdin 的真实子进程验证发送队列限额与停止。用已存在的空会话文件验证放行前 pi 没有加载（pi 加载后立即写入会话头），放行前 RPC 发送被拒；直接测试 gate：stdin 结束、内容不符、超长无换行时以退出码 75 退出且不加载入口，放行行与第一条 RPC 在同一次写入中到达时入口拿到完整的参数和下一行，CRLF 放行行被接受；停在 gate 的进程被 `stop` 时以退出码 75 退出（POSIX；Windows 上可能先被 Job 终止）。
- **进程树终止**：`bash` 工具及脱离 pi 进程组（POSIX 用 `setsid`）的后台进程都被清理，除 `leftovers` 为空外还在测试进程里独立确认该后台进程已不存在（三个平台）；pi 先被 SIGKILL、后代仍在时，`stop` 仍清理后代（三种覆盖方式）；`abort` 超时仍完成停止；`stop` 重复调用返回同一结果；`StopOptions` 显式 `undefined` 用默认值、`NaN` 和 `Infinity` 被拒；`coverage` 与平台和模式相符。
- **进程身份**：Windows Job 故障注入覆盖首次列举与登记之间的 PID 复用、未知占位的归属复核，以及已登记身份之后再次列举命中无关复用 PID；非成员身份不进入残留记录，已知成员仍独立确认退出。原生专用构建覆盖固定句柄上的归属、创建时间与存活查询及资源回收；真实 PID 复用仍属于未实测场景。创建时间不符的身份判为 `gone`；`stopByIdentity` 不对创建时间不符的身份发信号，并能停止被强杀宿主留下的 pi（macOS、Linux；Windows 上验证 pi 随 Job 终止）；记录的 PID 已成为另一个进程组的组长时，该组不会收到信号（macOS、Linux）；读进程表期间父进程的 PID 换了进程时，经由它找到的行被丢掉（用构造的进程表测试）；不是 pi-hostkit 创建的 cgroup 路径不会被整体终止（Linux）。
- **Linux cgroup**：CI 开启用户 systemd 实例并要求 cgroup 可用；另建 `Delegate=yes` scope 的两个真实子 cgroup，验证整棵子树清理及局部查询故障时独立子树仍清理；另一轮以 `containment: "snapshot"` 覆盖快照模式。内部故障测试覆盖旧内核逐 PID 的 EPERM、身份和成员资格查询失败、部分子树及最终列举错误、已知身份与未知 scope 同时保留、人口和目录查询不明、pi 保底及 PID 复用。真实 user scope 中注入验证 I/O 失败，确认 `stop()` 解析为带 scope 哨兵的报告且可重复读取。
- **密钥权限**：`ensurePrivateDir` 创建与收紧、`writePrivateFile` 排他且私有、父目录不私密时拒绝写入、Windows 上带私密 DACL 创建文件、`checkPrivate` 报告过宽的权限；macOS 上扩展 ACL 被报告并被 `ensurePrivateDir` 清除。
- **本地磁盘**：系统临时目录被判为本地，不存在的路径按最深的已存在祖先检查。隔离注入覆盖远程挂载边界、目标/祖先查询失败、原生卷查询失败、根目录缺失及悬空链接的实际写入位置。Linux auto CI 使用本机 SSH 服务经 SSHFS 建立真实远程挂载，验证拒绝挂载内的新路径，并以不可遍历目录验证查询失败不能借用本地祖先的结论。
- **规则核对**：`checkPiRules` 对所装 pi 返回 `ok`（本机核对过 1.5.0、1.6.1、1.7.0，CI 跑名单中最旧和最新的版本），不改变宿主的 `process.env` 和全局 HTTP dispatcher；按包目录和版本缓存，同一目录原地升级后用新模块比对。用转导出真实模块的假 pi 包验证：1.7.0 起缺少 `agent-dir-arg.js` 为 `unverifiable`，1.7.0 之前可以没有、且先取走 `--agent-dir` 的为 `mismatch`；不做 `--agent-dir` 预解析为 `mismatch`；read、write、edit、ls、grep、find 中任一工具不去掉开头的 `@` 都为 `mismatch`，`details` 有条数上限；结果只取决于工具的行为：经目录链接（Windows 上为 junction）加载、带查询串导入、用别名的 `createRequire` 取得路径函数的工具，规则相同时为 `ok`，不同时为 `mismatch`；预测的目标不存在时 read、edit、ls 改去访问别的目标为 `mismatch`；read、ls 的输出同时含预测目标和诱饵的为 `mismatch`；包入口按 Node 的条件导出顺序选取（`import` 键在 `node` 键之前时用 `import` 的入口）；edit、write、find 返回 `undefined` 或不含文字的 `content` 为 `unverifiable`，edit、write 同时改了别的文件也是；有不一致时 write 不执行；工具执行时进程的工作目录、`HOME`、`USERPROFILE`、临时目录、`APPDATA` 和 `XDG_*` 目录、agent 目录都在沙箱里，宿主设的 `PI_CODING_AGENT_SESSION_DIR` 被删除，比对结束后沙箱已删除；宿主的临时目录是相对路径时，沙箱建在按宿主工作目录解析出的临时目录里，比对为 `ok`；write 改为相对进程的工作目录解析、或在临时目录里留下文件时为 `mismatch`，宿主的工作目录和临时目录里什么都没有留下；比对开始时只删除超过 1 小时、有正确归属标记的旧沙箱，名字不符、没有过期、不是目录、是链接、没有标记、标记内容不对、标记是目录或链接的项不动；`fetch`、`net.connect`、DNS 查询，以及 Worker 线程里联网、直接用 `ChildProcess` 类、`process.binding("spawn_sync")`、`process.dlopen`、`process.execve`、监听命名管道或 Unix 套接字、直接用 `dgram.Socket`、`inspector.open`、加载时 `process.chdir`，都被拦下且为 `unverifiable`，测试用的本地服务器收不到连接；grep 找到的占位 rg 是空文件，POSIX 上没有执行权限，运行它被拦下且为 `unverifiable`；grep、find 绕过 `operations` 为 `unverifiable`；模块或工厂缺失、加载抛错、包入口认不出、返回值或诊断形状不认识、工厂或执行抛错时为 `unverifiable`；子进程崩溃、超时、没有给出结果时为 `unverifiable` 且不缓存；pi 的模块经 stdout 或结果管道写入的内容不能冒充结果，不带换行的 stdout 输出也不影响结果；宿主不在时子进程卡在异步操作上会自行退出。
- **已测名单**：`pi-tested.json` 格式正确、名单中的版本都受支持；矩阵取最旧和最新的版本（次版本线按数值排序）；格式错误的名单被拒；加入新次版本线后按顺序写回，已有的次版本线不能再加。
- **定位 pi**：版本下限、没有上限、预发布后缀与解析不了的版本号及各自的 `unsupportedReason`、`piPath` 的两种写法和显式失败不回退、目录入口拒绝；agent 环境变量的 file URL、Windows shell 路径、波浪号和默认规范化差分边界；临时 HOME 的官方安装布局、环境变量优先级、激活版本切换、损坏 marker/路径穿越/版本不符/CLI 缺失后的 npm 回退；自动定位安装。测试通过隔离副本注入 npm 根目录，不依赖 CI 机器有官方安装。
- **路径**：`test/pirules-paths.test.mjs` 把 `resolveToolPath`、`resolveReadToolPath`、`normalizeWindowsShellPath` 与所装 pi 的内部函数做函数级差分比对，`checkPiRules` 的行为核对另在沙箱里实际执行工具；符号链接与不存在的部分、悬空链接、链接循环、`isWithin` 的前缀边界、三个平台的比较键；macOS 上大小写不同的路径共用一把会话写锁。
- **故障注入**：记录路径探测抛错按损坏处理、获取或探测的意外异常后仍可重新取锁；严格存在性判断只把 ENOENT/ENODEV 当不存在，recorded scope 查询失败仍保留 cgroup 覆盖和未知 scope，gate 协议文件查询不明不能被其他已恢复候选掩盖；快照最后一次读取失败可见、单父查询失败保留独立分支。释放记录改名失败后锁与记录保持原样、可重试（含会话切换）；活写者和查询失败拒绝普通释放、显式切走可释放；单个后代 `EPERM` 或查询失败时其他后代与 pi 进程组继续清理，失败进入报告；RPC gate/命令/UI 有序背压、UTF-8/LF 字节限额、超限恢复、序列化抛错无 pending/计时器残留、写回调或同步写失败清理。Windows 验证 Global/SID 名称、创建的 owner/DACL、真实异主对象即使 DACL 允许 FullControl 也拒绝；CI 要求该异主测试执行，本机未提权可明确跳过。
- **macOS 卷检测**：CI 用 `hdiutil` 创建并挂载真实大小写敏感 APFS 磁盘映像，在其中验证路径比较、待创建路径和会话锁被拒绝。隔离测试副本注入探测函数及文件系统调用，覆盖敏感、不明、权限错误、挂载边界、文件级挂载、大小写硬链接、符号链接目标；确认 `pi-hostkit/paths` 禁用 native 加载仍可工作。测试接口不进入生产源码或公开类型化 API；快照依赖注入只在不导出的内部模块，进程查询模拟只在显式启用 Node 测试模块 mock 的子进程中使用。没有生产环境变量测试开关。
- **RPC 分帧**：只按 LF 切分（`U+2028`、`U+2029` 保留）、CR 去除、跨块拼接与多字节字符、记录上限、末尾半条记录、乱序响应、事件与 UI 请求分发、超时与迟到响应、超过 1024 次超时后迟到响应也不会交给复用了调用方 id 的新命令、非法 JSON、stdout 结束、监听器异常。

CI 还为 linux x64/arm64、darwin arm64/x64、win32 x64/arm64 构建预编译模块，并在非交叉编译的平台上加载一次。

### 尚未验证

- 同一 Windows 用户在两个真实登录会话中同时争用 Global mutex；CI 验证的是跨进程互斥、名称和安全属性。
- 真实旧内核：`cgroup.kill` 不可用、无 pidfd、Linux 6.9 之前的进程组 pidfd 退路仅通过故障注入验证，不等于在旧内核上实测。
- 真实的 PID 复用和机器重启后的身份判断（测了伪造创建时间的记录，以及记录的 PID 属于另一个进程组组长的情况）。
- 身份检查与发信号之间的竞态（见“剩余风险”），以及 Linux pidfd 的进程组信号在 6.9 之前的内核上的退回路径。
- Windows 原生进程表快照之后真实 PID 被复用的竞态。
- 原生故障注入没有穷尽 `LocalFree` 失败、全部 N-API 内存耗尽、主操作与回收同时失败的组合及罕见系统返回值；释放故障包装器的限制见[边界清单](failure-boundaries.md#注入覆盖限制)。
- macOS 快照模式的两种盲窗：已收窄承诺并以 `coverage` 标明，没有消除，也没有测试。
- NFS、SMB 等具体网络协议的真实挂载；Linux CI 实测的是经本机 SSH 服务建立的 SSHFS 挂载及其中的权限查询失败，不能替代所有远程文件系统的实测。
- Windows 原生 PowerShell 和 junction 的路径校验。
- NTFS 按目录开启的大小写敏感（比较键会把这类目录中只有大小写不同的两个文件视为同一路径）。
- Linux 没有用户 systemd 实例时自动退回快照模式（快照模式本身已用 `containment: "snapshot"` 测试）。
- 预编译模块随包分发后的安装体验。

## 剩余风险

- **快照盲窗**：在 macOS 上（及不用 cgroup 的 Linux 上），以下两种情况会留下孤儿进程，且复查无法发现（`leftovers` 仍为空，所以必须以 `coverage: "snapshot_visible"` 标明覆盖边界）：
  1. 两次快照之间，后代进程 `setsid` 后其父进程退出，接着 pi 被 SIGKILL；
  2. `bash` 用 `nohup … &` 起了后台进程，而该命令在第一次快照之前就结束了（pi 正常停止时也会遗漏）。

  可以调研的办法：在 pi 里用扩展包住 `bash` 工具，命令一启动就把进程组上报给宿主，以兜住早退的后台进程（视 pi 扩展接口能力而定，目前不承诺）。
- **身份检查到发信号的竞态**：每次发信号前都核对进程身份，但只有能把目标固定住时，核对和发送之间才没有空当。固定得住的情况：Windows（在已核对身份的句柄上 `TerminateProcess`）、Linux 的单个进程（pidfd）、Linux 6.9 起组长仍在的进程组（组长的 pidfd，打开后再核对已记录的成员仍在组内）、宿主停止自己尚未回收的子进程 pi。固定不住、存在“检查后再 `kill`”空当的情况：macOS 上终止 pi 以外的进程（pi 的后代、进程组），Linux 上组长已退出或内核早于 6.9 时的进程组信号（`kill(-pgid)`，发送前重新核对已记录的成员仍在组内），以及没有 pidfd 的 Linux 内核（5.3 之前）。要在其间发错信号，目标必须恰好退出、它的 PID（或组号）又被新进程用上；两个系统都按顺序分配 PID，需要在这段时间里把 PID 空间用完一圈。正常执行时这段时间很短，但宿主进程可能在核对之后被系统调度暂停，所以没有时间上限的保证。这项风险已确认接受，没有消除。
- **写者已退出、后代仍在（无 cgroup）**：macOS 和不用 cgroup 的 Linux 上，`recoverPreviousWriter` 判断记录的 `writer` 已退出时返回 `none`，不清理它可能留下的后代进程（这些进程不写会话文件，但可能占用资源）：pi 已退出后，按 PID 或进程组号找到的进程无法确认属于它。Linux cgroup 模式下会清空它的 scope；Windows 上 Job 已终止这些进程。
- **非受管进程**：不是由受管进程启动的进程（如通过计划任务、系统服务、`launchd`、`systemd` 启动的）不在 Job、scope、进程组或进程树里，无法清理。
- **未记录的已放行 pi**：不按协议（不经 `spawnWriter` 或不写 `writer`）放行的 pi，在 macOS 和 Linux 上无法按命令行找到，恢复只能返回 `failed`，由用户确认。
- **路径校验的时间差**：校验与 pi 实际打开文件之间存在时间差，期间链接被替换会绕过校验（TOCTOU）。路径校验只是工具层的限制，不是沙箱。
- **Linux 环境变量**：cgroup 模式下 pi 能看到宿主的 `XDG_RUNTIME_DIR` 和 `DBUS_SESSION_BUS_ADDRESS`（`spec.env` 中未指定时），可经用户会话总线访问用户的 systemd 实例。pi 本来就以同一系统用户运行，这不扩大权限边界。
