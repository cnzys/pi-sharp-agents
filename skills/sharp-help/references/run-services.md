# run_service 服务运行参考

本文件用于回答 pi-sharp-agents 中 `run_service` 的定位、调用参数、会话生命周期、日志与故障恢复问题。`run_service` 用于在软件开发过程中运行和检查当前项目的长驻服务，不是通用后台任务工具，也不执行一次性脚本或后台委派。

## 定位与可用范围

`run_service` 的职责是启动、查询、读取日志和停止开发测试所需的服务，例如 Web 前端、API 服务或本地依赖服务。需要执行有明确结束条件的一次性命令时，使用普通命令执行工具；需要委派独立子任务时，使用 `Agent`，不要用 `run_service` 代替。

主 Agent 和全部 subagent 都可以调用 `run_service`，包括 `explore` 和 `documentalist`。subagent 不直接启动服务进程：请求通过主会话的本地 HTTP runtime 转发，由主会话中的 `RunServiceManager` 统一持有和停止服务。服务归主会话所有，不归启动它的 subagent 所有。`reviewer`、`documentalist` 可在任务确需时运行与当前任务直接相关的服务，但仍遵守只读评审和文档文件边界，不得借此执行无关写操作或超出角色职责的命令。

子进程的 companion 扩展 `src/run-service-extension.ts` 是内置入口，由 `src/process-executor.ts` 在 `--no-extensions` 之后自动用 `-e` 加载，并自动加入 `run_service` 工具。它不需要用户配置 `[subagent].extensions` 白名单，也不受第三方扩展自动发现限制。该入口不是 `src/index.ts` 在主进程注册的 `Agent` 工具，不构成继续委派能力。

## 调用前准备

`run_service` 只在受信任项目中允许启动服务。项目信任在会话开始时确定；未受信任项目调用 `start` 会返回 `project_untrusted`。服务进程继承当前用户的操作系统权限，工具不是沙箱。

Agent 在启动前读取项目根目录的 `.pi/run-services.toml`，选择已有服务定义，或根据项目实际命令补充定义。仓库中的该文件是最小示例，只声明服务的 `command` 和 `cwd`；`env`、`port` 可按需补充。`.pi/run-services.toml` 是供 Agent 阅读的静态示例和约定，runtime 不会自动解析或加载它。每次 `start` 都必须显式传入 `command`、`cwd` 和实际需要的 `env`、`port`，不能只传服务名或 TOML 路径。

与仓库文件一致的最小示例：

```toml
# 供 Agent 阅读的静态示例。run_service 管理器不会加载此文件。
version = 1

[services.web]
command = ["npm", "run", "dev"]
cwd = "."

[services.api]
command = ["node", "src/server.js"]
cwd = "."
```

`cwd` 可以是项目内相对路径或绝对路径。manager 先对项目根目录和 `cwd` 执行 `realpath`，再确认解析后的目录仍位于项目根目录内；符号链接指向项目外、目录不存在或路径不是目录时，启动失败并返回 `invalid_cwd`。这项检查限制工作目录逃逸，不限制服务进程内部访问其他文件。

`command` 是 executable 加 arguments 的数组，按 `shell: false` 直接启动。管道、重定向、`&&`、环境变量展开和通配符不会由工具解释；需要这些行为时，把明确的 shell 命令及脚本路径放入数组，并确认其安全性。

`env` 会覆盖继承自主进程的同名环境变量，未列出的变量继续继承。`port` 只是结果和元数据中公布的端口，不会设置环境变量、不会检测端口占用，也不会等待服务就绪。需要服务监听特定端口时，在命令参数或 `env` 中显式设置。

## 工具参数

工具名固定为 `run_service`。所有 action 共用严格字段校验，未知字段和跨 action 字段都会被拒绝。

| 字段         | 类型                   | 必填                              | 默认值  | 约束                                                     |
| ------------ | ---------------------- | --------------------------------- | ------- | -------------------------------------------------------- |
| `action`     | string                 | 是                                | 无      | 只接受 `start`、`status`、`logs`、`stop`、`list`         |
| `service`    | string                 | `start`、`status`、`logs`、`stop` | 无      | 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`；`list` 不接受此字段 |
| `command`    | string[]               | `start`                           | 无      | 至少一项，每项为非空字符串；不经 shell 解释              |
| `cwd`        | string                 | `start`                           | 无      | 项目内已存在目录；相对路径按项目根解析                   |
| `env`        | Record<string, string> | 否                                | `{}`    | 值必须是字符串；覆盖主进程同名变量                       |
| `port`       | integer                | 否                                | 未设置  | `0..65535`；仅作公布用途，不代表就绪或可用性检查         |
| `tail_lines` | integer                | 否                                | `200`   | `0..2000`；只用于 `logs`                                 |
| `tail_bytes` | integer                | 否                                | `51200` | `0..51200`，即 50 KiB；只用于 `logs`                     |

各 action 的附加规则：

- `start` 接受 `service`、`command`、`cwd`、可选 `env` 和 `port`。
- `status` 只接受 `action` 和 `service`。
- `logs` 接受 `action`、`service`、可选 `tail_lines` 和 `tail_bytes`。
- `stop` 只接受 `action` 和 `service`。
- `list` 只接受 `action`。

## TUI 状态与 /serv overlay

在交互式 TUI 中执行 `/serv` 打开服务 overlay。命令要求当前模式为 `tui`、存在可用 UI，且 `ctx.ui.custom` 可用；条件不满足或 runtime 未初始化时，命令显示警告并返回。overlay 只适用于主会话，subagent 继续通过 `run_service` 操作同一批服务。

### 底部状态

原生 Pi TUI 底部通过标准 `ctx.ui.setStatus()` 显示 `N serv`，状态键为 `run-services`。`N` 只统计状态精确等于 `running` 的服务；`starting`、`stopping`、`stopped` 和 `failed` 都不计入，没有运行中服务时显示 `0 serv`。

状态在会话启动时发布，此后每 1000 ms 刷新一次；`run_service` 工具执行结束后也会立即刷新。subagent 发起的服务操作通过同一 runtime 更新服务状态，最多在 1 秒后反映到状态和 overlay。会话关闭时清除状态项和 overlay。

安装 `pi-statusline` 时，`run-services` 显示在主状态行的 `rewind` 之后。未安装时，状态项仍由原生 Pi TUI 底部显示。这里使用标准 extension status，不引入基于文件或环境变量的 provider 协议；subagent 与主会话之间仍使用现有本地 HTTP runtime 转发请求。

### overlay 列表与详情

overlay 打开时读取服务列表，并每 1000 ms 刷新一次。列表展示服务名和状态；内容区足够宽时，还展示 PID、端口、时长和任务 ID。选中服务的详情展示时长、任务 ID、`stdoutPath` 和 `stderrPath`。PID 或端口缺失时显示 `-`。

各列和详情按内容区宽度逐步显示：PID 列至少需要 40 字符内容宽度，端口列至少需要 58 字符，时长列至少需要 82 字符，任务 ID 列至少需要 108 字符；详情中的时长、任务 ID 和日志路径分别至少需要 48、72 和 100 字符内容宽度。窄屏隐藏部分信息，但不会改变服务数据或状态统计。

| 按键          | 列表视图               | 日志视图         |
| ------------- | ---------------------- | ---------------- |
| `↑↓`          | 循环选择服务           | 逐行滚动日志     |
| `PgUp`/`PgDn` | 不处理                 | 按 12 行视口翻页 |
| `r`           | 立即刷新               | 立即刷新         |
| `l`           | 打开选中服务的日志视图 | 不处理           |
| `s`           | 请求停止选中服务       | 不处理           |
| `q`           | 关闭 overlay           | 关闭 overlay     |
| `Esc`         | 关闭 overlay           | 返回列表         |

### 日志视图

日志视图显示当前选中服务日志的尾部，默认使用 `tail_lines: 200` 和 `tail_bytes: 51200`，并标记是否因上限而截断。视图每 1000 ms 重新读取尾部，支持滚动；它不是实时日志流。按 `Esc` 返回列表，按 `q` 关闭 overlay。

## 最小调用示例

先读取 `.pi/run-services.toml`，再把选定服务的启动定义传给 `start`。以下示例假定项目存在 `package.json`，其中 `dev` 脚本启动 Web 服务，并在最小 `command`/`cwd` 定义上按需补充 `env` 和 `port`：

```json
{
  "action": "start",
  "service": "web",
  "command": ["npm", "run", "dev"],
  "cwd": ".",
  "env": { "NODE_ENV": "development" },
  "port": 5173
}
```

预期结果包含 `action: "start"`、`service: "web"`、`taskId`、`launchHash`、stdout/stderr 路径，进程已创建时还包含 `pid`。初始状态通常是 `starting`；调用 `status` 确认状态，按需调用 `logs` 检查启动输出。工具不等待服务监听端口。

```json
{ "action": "status", "service": "web" }
```

```json
{ "action": "logs", "service": "web", "tail_lines": 100, "tail_bytes": 10240 }
```

```json
{ "action": "list" }
```

```json
{ "action": "stop", "service": "web" }
```

`stop` 发起停止后可能返回 `stopping`，随后用 `status` 确认结果。服务已停止时重复 `stop` 返回 `stopped`；从未启动或已不在当前会话时返回 `unknown`。

## 同服务幂等与 launch spec 冲突

同一主会话内，`service` 是服务标识。对仍在 `starting`、`running` 或 `stopping` 状态的服务再次调用 `start` 时：

- launch spec 完全相同：返回已有任务，不重复启动。launch spec 包含 `service`、`command`、`cwd`、`env` 和可选 `port`；`env` 键排序后计算 SHA-256 `launchHash`，所以仅环境变量顺序不同仍视为同一 spec。
- launch spec 不同：返回 `service_conflict`，不会替换现有进程。先 `stop` 并确认旧任务结束，再以新 spec 启动。
- 旧任务正在停止：返回 `stop_in_progress`，等待停止完成后再启动。

任务已进入 `stopped` 或 `failed` 后，再次 `start` 会创建新的 `taskId` 和新的运行目录。`list` 和 `status` 只反映当前主会话 manager 中的任务，不会扫描或接管其他会话遗留的进程。

## 运行态、日志与停止行为

每次启动的运行目录为：

```text
<projectRoot>/.tmp/run-services/<sessionId>/<service>/<taskId>/
├── meta.json
├── stdout.log
└── stderr.log
```

`sessionId` 中的不安全字符会替换为 `_`，并截断到 128 个字符。`meta.json` 记录服务名、任务 ID、launch hash、完整 `command` 数组、解析后的 `cwd`、环境变量键名 `envKeys`、状态、PID、POSIX `processGroupId`、端口、开始和结束时间、退出码或信号、错误文本 `error`，以及日志路径。`command` 保留 executable 和全部启动参数；环境变量值不持久化。`processGroupId` 只在 POSIX 服务创建 PID 后记录，`error` 只在任务记录错误时出现。运行目录和日志按 POSIX 权限创建（目录 `0700`，文件 `0600`）；Windows 权限语义不同。

`logs` 只读取已有日志的尾部，默认最多 200 行、50 KiB，硬上限为 2000 行、50 KiB。stdout 与 stderr 分别按上限读取，再按 stdout 在前、stderr 在后的顺序合并，并对合并文本再次应用上限；输出不是两个流的严格时间交错。达到任一行数或字节上限时，结果标记 `truncated: true`。`logs` 工具调用不跟随文件、不提供实时流、不会持续推送 TUI，也不会自动刷新；`/serv` 日志视图每秒重新读取尾部，需要新输出时可再次调用 `logs` 或按 `r`。

服务退出码为 `0` 时状态为 `stopped`，非零退出或被信号终止时状态为 `failed`。工具不自动重启失败或退出的服务；确认日志和原因后，重新调用 `start`。

主会话关闭时，`RunServiceRuntime.shutdown()` 会关闭本地 HTTP server，并对所有活动任务调用 `stopAll()`。`stopAll()` 默认等待预算为 3000 ms；外层 `session_shutdown` 的总预算为 4000 ms，同时等待 runtime 关闭和 subagent 取消，两个预算不是先后累加。Windows 使用 `taskkill /PID <pid> /T /F` 停止进程树；POSIX 向 detached 子进程的进程组发送 `SIGTERM`，1000 ms 后仍未退出则发送 `SIGKILL`。`stopAll()` 是有界清理，不保证每个服务都已完成退出。

### 会话切换与 subagent 结束

以下主会话操作都会触发原 runtime 的自动 `stopAll()`，而不是把服务移交给新会话：

- `quit`：关闭会话；
- `new`：创建新会话；
- `resume`：恢复历史会话；
- `fork`：从历史会话创建分支；
- `reload`：重新加载扩展。

因此，切换或恢复会话后应重新调用 `list`，需要时重新 `start`；不要假设旧服务仍在运行。主会话内的 subagent 完成、失败、超时或中止不会自动停止服务，因为服务由主会话持有，不随 subagent 的 `Agent` run 生命周期销毁。需要停止时，由主 Agent 或任一 subagent 显式调用 `stop`。

## 错误与恢复

| 错误码                                                | 含义与恢复方向                                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `invalid_run_service_arguments` / `invalid_arguments` | schema 或 manager 校验失败；按字段路径修正，launch 字段只能用于 `start`                       |
| `project_untrusted`                                   | 项目未受信任；先确认并信任项目，不要在不可信仓库中启动服务                                    |
| `invalid_cwd`                                         | `cwd` 不存在、不是目录或 realpath 后逃逸项目根；改回项目内目录                                |
| `service_conflict`                                    | 同名服务仍在运行且 launch spec 不同；先停止旧服务                                             |
| `stop_in_progress`                                    | 同名服务正在停止；等待结束后再启动                                                            |
| `not_found`                                           | 当前会话没有该服务；先 `start` 或用 `list` 核对名称                                           |
| `spawn_failed`                                        | 可执行文件或参数导致进程启动失败；检查 `command` 和运行环境                                   |
| `runtime_path_escape`                                 | 运行目录解析后逃逸项目根；检查 `.tmp/run-services` 是否被替换为逃逸符号链接                   |
| `io_error`                                            | 运行目录、日志或元数据读写失败；检查磁盘、权限和路径                                          |
| `shutting_down`                                       | runtime 或 manager 正在关闭；等待新会话就绪后重试                                             |
| `start_cancelled`                                     | 启动被同一服务的 `stop` 取消；确认旧任务结束后再启动                                          |
| `main_unavailable`                                    | subagent 未收到主会话 endpoint/token，或主会话 runtime 不可用；确认主会话已加载扩展且仍在运行 |
| `service_error`                                       | 主会话返回业务或 HTTP 错误；查看消息、`serverCode` 和 `details`                               |

工具失败时，模型可见的 `content` 文本会明确包含 `code` 和 `message`；manager 校验失败还列出 `errors`。subagent 的 companion 扩展遇到 endpoint/token 缺失或转发失败时，以 JSON 错误对象返回 `code`、`message` 及可选的 `status`、`serverCode`、`details`。`logs` 失败同样进入错误格式化分支，不会显示 `（无输出）`；只有成功读取且日志为空时才显示 `（无输出）`。

schema 校验失败可能由 Pi 直接返回原生 `Validation failed for tool "run_service"`，不进入 manager。业务错误通过工具结果文本中的 `code`、`message` 和可选的 `errors` 返回；结构化 `details` 另含对应字段。

## Pi 崩溃或强杀后的手工恢复

Pi 被崩溃、终端强制关闭或操作系统强杀时，不会执行正常的 `session_shutdown`，因此不保证自动停止服务。服务可能仍在监听端口，`meta.json` 也可能停留在 `running` 或 `starting`。不要仅凭旧状态或 PID 直接杀进程；PID 可能已经被其他进程复用。

### 1. 核对运行目录与元数据

在项目根目录检查 `.tmp/run-services/`，按最近修改时间找到相关 `<sessionId>/<service>/<taskId>/`，读取 `meta.json`。核对 `service`、`taskId`、`command`、`cwd`、`startedAt`、`pid`、POSIX `processGroupId`、`error` 和 `stdoutPath`/`stderrPath`，确认它属于要清理的主会话，并用持久化的 `command` 和错误文本辅助判断服务用途与失败原因。

### 2. 核对 PID 与命令行

Windows PowerShell：

```powershell
Get-CimInstance Win32_Process -Filter "ProcessId = <pid>" |
  Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine
```

POSIX shell：

```sh
ps -p <pid> -o pid=,ppid=,args=
```

把 `<pid>` 替换为 `meta.json` 中的真实 PID。将持久化的 `command` 数组和 `cwd` 与实际可执行文件、参数、工作目录逐项比对，并检查子进程和 `error`。无法确认归属时，不要终止进程；先检查其他 task 目录、当前监听端口的进程和项目启动脚本。

### 3. 停止已确认的服务进程

Windows 在命令提示符或 PowerShell 中执行，`<pid>` 使用十进制 PID：

```powershell
taskkill /PID <pid> /T /F
```

`/T` 同时停止子进程树，`/F` 强制结束。执行后再次运行进程查询，确认目标进程树已经消失。

POSIX 服务以 detached 进程组启动，`meta.json` 的 `processGroupId` 记录该进程组 ID，正常情况下等于根进程 PID。仅在 `command`、实际命令行和进程组核对通过后，向 `processGroupId` 发送 `SIGTERM`：

```sh
kill -TERM -<processGroupId>
```

等待后重新检查进程组；仍未退出时再发送 `SIGKILL`：

```sh
kill -KILL -<processGroupId>
```

不要对非本工具创建的进程、已复用的 ID 或不是该工具启动的进程组执行负 PID 信号。若根进程已退出但子进程仍在，应优先使用已记录的 `processGroupId`，并依据已核对的子进程命令行处理；旧版元数据缺少该字段时，只有确认根 PID 仍是目标进程组 ID 才能用它替代。

### 4. 验证并保留诊断

确认服务端口已释放、相关进程已退出。保留 `meta.json` 和日志用于排查；确认无需恢复历史任务后，再删除对应的 `<taskId>` 目录。重新进入可信项目会话后，用 `list` 确认新会话状态，再按需 `start`；工具不会自动接手上个会话的服务。

## 实现依据

- `src/index.ts`：主会话 runtime 的创建、`session_start` 替换、`session_shutdown` 清理、`/serv` 命令注册，以及 `run-services` 状态发布与 1000 ms 轮询。
- `src/run-service-ui.ts`：服务列表、日志视图、按键处理、宽度适配与 1000 ms 刷新。
- `src/constants.ts`：`RUN_SERVICE_STATUS_KEY = "run-services"`。
- `src/run-service-runtime.ts`：会话级 manager 与本地 HTTP server 的关闭流程。
- `src/run-service-manager.ts`：启动、幂等与冲突、realpath 检查、运行目录、日志尾部、停止与元数据。
- `src/run-service-tool.ts`：action、字段约束、launch hash 和结果格式化。
- `src/run-service-extension.ts`：subagent companion 工具注册与请求转发。
- `src/process-executor.ts`：subagent companion 的自动 `-e` 加载和工具注入。
- `.pi/run-services.toml`：供 Agent 阅读的项目示例，不属于 runtime 自动加载配置。
