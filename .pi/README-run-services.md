# run_service 使用说明

`run_service` 用于在软件开发场景中运行、检查和停止当前项目的长驻服务。它不是通用后台任务工具，不用于一次性脚本，也不代替 `Agent` 后台委派。需要明确结束条件的命令时，使用普通命令执行工具；需要独立子任务时，使用 `Agent`。

## 谁能使用、服务归谁

主 Agent 和全部 subagent 都可以调用 `run_service`，包括 `explore`、`documentalist` 在内的内置 agent。subagent 只把请求转发给主会话，不直接启动服务进程。

服务归主会话所有。启动服务的 subagent 完成、失败、超时或中止都不会停止服务；需要停止时，由主 Agent 或任一 subagent 显式调用 `stop`。

`reviewer` 和 `documentalist` 也可在任务确需时通过 `run_service` 运行、检查或停止与当前任务直接相关的开发/测试服务，但 `reviewer` 仍不得修改文件、shell 仍只限只读 git 命令，`documentalist` 仍只修改分配的文档；不得借此执行无关写操作或超出角色职责的命令。

subagent companion 扩展 `src/run-service-extension.ts` 由 `src/process-executor.ts` 在内置扩展阶段自动通过 `-e` 加载，并自动加入 `run_service` 工具。无需把该入口写入 `[subagent].extensions`，也无需用户白名单。它不是继续委派入口。

## 前置条件与项目配置

启动服务前，项目必须已受 Pi 信任。未受信任项目调用 `start` 会返回 `project_untrusted`。服务进程拥有当前用户的操作系统权限；`run_service` 不是沙箱。

先读取项目根目录的 `.pi/run-services.toml`。仓库中的该文件是最小示例，只声明服务的 `command` 和 `cwd`；`env`、`port` 可按需补充。该文件供 Agent 阅读，runtime 不会自动加载。选择服务后，把完整 `command`、`cwd` 和实际需要的 `env`、`port` 传给 `start`，不要只传服务名或配置文件路径。

以下最小示例与仓库 `.pi/run-services.toml` 一致：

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

- `command`：可执行文件及参数数组，至少一项，每项为非空字符串；按 `shell: false` 启动，不解释管道、重定向、`&&` 或通配符。
- `cwd`：必填字符串，相对路径按项目根目录解析，也可以是绝对路径。manager 对项目根和 `cwd` 执行 `realpath`，拒绝不存在、非目录或解析后逃逸项目根的路径。这项检查不限制服务进程内部的文件访问。
- `env`：可选字符串映射，默认 `{}`；覆盖主进程同名环境变量，其余变量继承。
- `port`：可选整数，范围 `0..65535`；只用于结果和元数据公布，不设置环境变量、不检测占用、不等待就绪。

## action 与参数

工具名固定为 `run_service`，只接受五个 action。字段校验严格，未知字段或跨 action 字段会被拒绝。

| action   | 参数                                            | 行为                                     |
| -------- | ----------------------------------------------- | ---------------------------------------- |
| `start`  | `service`、`command`、`cwd`、可选 `env`、`port` | 启动服务，或返回同名活动任务             |
| `status` | `service`                                       | 返回当前任务状态、PID、端口、退出信息等  |
| `logs`   | `service`、可选 `tail_lines`、`tail_bytes`      | 读取 stdout/stderr 日志尾部              |
| `stop`   | `service`                                       | 请求停止服务，需用 `status` 确认最终状态 |
| `list`   | 无                                              | 列出当前主会话 manager 中的服务          |

`service` 在除 `list` 外都必填，必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*$`，即以字母或数字开头，后续可含字母、数字、点、下划线和连字符。

`logs` 的 `tail_lines` 是整数，默认 `200`，范围 `0..2000`；`tail_bytes` 是整数，默认 `51200`（50 KiB），范围 `0..51200`。两项都只用于 `logs`。

## TUI 状态与 /serv 交互

在交互式 TUI 中执行 `/serv` 打开服务 overlay。非 TUI 模式、没有可用 UI 或 runtime 未初始化时，命令会显示警告，不打开 overlay。overlay 属于主会话；subagent 通过现有 `run_service` 工具操作同一批服务。

原生 Pi TUI 底部通过标准 extension status 显示 `N serv`。`N` 只统计状态为 `running` 的服务，不把 `starting`、`stopping`、`stopped` 或 `failed` 计入；没有运行中服务时显示 `0 serv`。状态和 overlay 每 1000 ms 刷新一次，工具执行结束后也会立即刷新状态，因此 subagent 发起的服务操作最多在 1 秒后反映到状态与 overlay。

overlay 列表和选中服务详情展示以下信息：

- 服务名与状态；
- PID 与端口，未提供时显示 `-`；
- 服务时长，结束时间已知时计算到结束时间；
- 选中服务的任务 ID，以及 stdout 和 stderr 日志路径。

内容区宽度足够时，列表表头依次显示 `service`、`status`、`pid`、`port`、`uptime` 和 `taskId`；选中服务详情另行显示时长、任务 ID 和日志路径。窄屏会按宽度隐藏部分列或详情，不改变服务数据。

| 按键          | 列表视图           | 日志视图     |
| ------------- | ------------------ | ------------ |
| `↑↓`          | 循环选择服务       | 逐行滚动     |
| `PgUp`/`PgDn` | 不处理             | 翻页滚动     |
| `r`           | 立即刷新           | 立即刷新     |
| `l`           | 打开选中服务的日志 | 不处理       |
| `s`           | 请求停止选中服务   | 不处理       |
| `q`           | 关闭 overlay       | 关闭 overlay |
| `Esc`         | 关闭 overlay       | 返回列表     |

日志视图显示选中服务日志的尾部，并标记输出是否因行数或字节上限而截断；它每秒重新读取尾部，不是实时日志流。

安装 `pi-statusline` 时，`run-services` 状态项显示在主状态行的 `rewind` 之后。未安装 `pi-statusline` 时，`N serv` 仍显示在原生 Pi TUI 底部。该显示使用标准 extension status，不引入基于文件或环境变量的 provider 协议；subagent 请求仍通过现有本地 HTTP runtime 转发。

## 启动与检查示例

以下示例假定项目存在 `package.json`，且 `dev` 脚本启动 Web 服务，并在最小 `command`/`cwd` 定义上按需补充 `env` 和 `port`。先读取 `.pi/run-services.toml`，再提交完整启动定义：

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

结果包含 `action`、`service`、`taskId`、`launchHash` 和日志路径；进程已创建时还包含 `pid`。初始状态通常为 `starting`，工具不等待服务监听端口。

```json
{ "action": "status", "service": "web" }
```

```json
{ "action": "list" }
```

需要检查最近输出时再次调用：

```json
{ "action": "logs", "service": "web", "tail_lines": 100, "tail_bytes": 10240 }
```

完成开发测试后停止服务：

```json
{ "action": "stop", "service": "web" }
```

`stop` 可能先返回 `stopping`，随后调用 `status` 确认。已停止的服务重复 `stop` 返回 `stopped`；当前会话没有该服务时返回 `unknown`。

## 同服务幂等与 launch spec 冲突

同一主会话内，`service` 是唯一服务标识。对 `starting`、`running` 或 `stopping` 的同名服务再次 `start`：

- launch spec 相同：返回已有任务，不重复启动。spec 包含 `service`、`command`、`cwd`、`env` 和可选 `port`；环境变量键排序后计算 SHA-256 `launchHash`，仅键顺序不同仍视为相同。
- launch spec 不同：返回 `service_conflict`，不替换现有进程。先 `stop` 并确认旧任务结束，再用新 spec 启动。
- 正在停止：返回 `stop_in_progress`，等待停止完成后再启动。

任务已为 `stopped` 或 `failed` 时，再次 `start` 会创建新 `taskId`。`list` 和 `status` 只查看当前会话，不扫描或接管其他会话遗留的进程。

## 运行目录与日志

每次启动使用独立目录：

```text
<projectRoot>/.tmp/run-services/<sessionId>/<service>/<taskId>/
├── meta.json
├── stdout.log
└── stderr.log
```

`sessionId` 中不安全字符会替换为 `_`，最多保留 128 个字符。`meta.json` 保存服务、任务、launch hash、完整 `command` 数组、解析后的 `cwd`、环境变量键名 `envKeys`、状态、PID、POSIX `processGroupId`、端口、时间、退出码或信号、错误文本 `error` 和日志路径。`command` 可包含启动参数；环境变量值不持久化，`error` 只在任务记录错误时出现，`processGroupId` 只在 POSIX 服务创建 PID 后记录。目录以 `0700`、文件以 `0600` 模式创建；Windows 使用自身权限语义。

`logs` 只读取日志尾部，默认最多 200 行和 50 KiB，硬上限为 2000 行和 50 KiB。stdout、stderr 分别读取后按 stdout 在前、stderr 在后的顺序合并，并再次应用上限；两个流不保证严格时间交错。达到限制时结果为 `truncated: true`。

日志读取不跟随文件、不提供实时流、不持续推送 TUI，工具调用也不会自动刷新；`/serv` 日志视图每秒重新读取尾部。需要最新输出时再次调用 `logs`。服务正常退出时状态为 `stopped`，非零退出或被信号终止时为 `failed`；工具不自动重启，确认原因后重新 `start`。

## 会话切换与自动清理

`quit`、`new`、`resume`、`fork` 和 `reload` 都会关闭原 runtime 并自动调用 `stopAll()`，不会把服务移交给新会话。切换后用 `list` 重新确认，需要时重新 `start`。

自动清理会关闭主会话的本地 HTTP server，并停止活动服务。`stopAll()` 默认等待预算为 3000 ms；外层 `session_shutdown` 的总预算为 4000 ms，同时等待 runtime 关闭和 subagent 取消，两个预算不是先后累加。自动清理是有界操作，不保证每个服务都已完成退出。Windows 使用 `taskkill /PID <pid> /T /F` 停止进程树；POSIX 向 detached 进程组发送 `SIGTERM`，1000 ms 后仍未退出则发送 `SIGKILL`。

## 常见错误

| 错误码                                                | 处理                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------- |
| `invalid_run_service_arguments` / `invalid_arguments` | schema 或 manager 校验失败；按字段路径修正，launch 字段只能用于 `start` |
| `project_untrusted`                                   | 确认并信任项目；不要在不可信仓库中启动服务                              |
| `invalid_cwd`                                         | 改用项目内已存在目录，检查符号链接是否逃逸                              |
| `service_conflict`                                    | 先停止同名旧服务                                                        |
| `stop_in_progress`                                    | 等待停止完成后重试                                                      |
| `not_found`                                           | 先 `start`，或用 `list` 核对服务名                                      |
| `spawn_failed`                                        | 检查可执行文件、参数和运行环境                                          |
| `runtime_path_escape`                                 | 检查 `.tmp/run-services` 是否被替换为逃逸符号链接                       |
| `io_error`                                            | 检查目录、日志权限和磁盘状态                                            |
| `shutting_down`                                       | runtime 或 manager 正在关闭；等待新会话就绪后重试                       |
| `start_cancelled`                                     | 启动被同一服务的 `stop` 取消；确认旧任务结束后再启动                    |
| `main_unavailable`                                    | 确认主会话已加载扩展且 runtime 仍在运行                                 |
| `service_error`                                       | 查看 `message`、`serverCode` 和 `details` 定位主会话错误                |

工具失败时，模型可见的 `content` 文本会明确包含 `code` 和 `message`；manager 校验失败还列出 `errors`，subagent 转发失败以 JSON 错误对象返回 `code`、`message` 及可选的 `status`、`serverCode`、`details`。`logs` 失败同样返回错误文本，不会显示 `（无输出）`；只有成功读取且日志为空时才显示 `（无输出）`。

schema 错误也可能由 Pi 原生返回 `Validation failed for tool "run_service"`，不进入 manager。

## Pi 崩溃或强杀后的手工恢复

Pi 崩溃、终端被强制关闭或进程被强杀时，正常的 `session_shutdown` 不会执行，因此不保证自动停止服务。服务可能仍在运行，`meta.json` 也可能停留在 `running` 或 `starting`。不要仅凭旧状态或 PID 直接终止进程，PID 可能已复用。

### 1. 找到并核对元数据

在项目根目录检查 `.tmp/run-services/`，按最近修改时间定位相关 `<sessionId>/<service>/<taskId>/`，读取 `meta.json`。核对 `service`、`taskId`、`command`、`cwd`、`startedAt`、`pid`、POSIX `processGroupId`、`error` 和日志路径，确认它属于目标主会话，并用 `command` 和错误文本辅助判断服务用途与失败原因。

### 2. 核对实际命令行

Windows PowerShell：

```powershell
Get-CimInstance Win32_Process -Filter "ProcessId = <pid>" |
  Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine
```

POSIX shell：

```sh
ps -p <pid> -o pid=,ppid=,args=
```

将 `<pid>` 替换为真实 PID。把 `meta.json` 的 `command` 数组和 `cwd` 与实际可执行文件、参数、工作目录及子进程逐项比对，并查看 `error` 是否存在。无法确认归属时不要杀进程；继续核对其他 task 目录、监听端口和项目启动脚本。

### 3. 终止已确认的进程树

Windows 命令提示符或 PowerShell：

```powershell
taskkill /PID <pid> /T /F
```

`/T` 停止子进程树，`/F` 强制结束。执行后重新查询，确认进程树消失。

POSIX 服务以 detached 进程组启动，`meta.json` 的 `processGroupId` 记录该进程组 ID，正常情况下等于根进程 PID。核对 `command`、实际命令行和进程组后，向 `processGroupId` 发送 `SIGTERM`：

```sh
kill -TERM -<processGroupId>
```

等待后重新检查进程组；仍未退出时发送 `SIGKILL`：

```sh
kill -KILL -<processGroupId>
```

不要对非本工具创建、ID 已复用或未经核对的进程组执行负 PID 信号。若根进程已退出但子进程仍在，优先使用已记录的 `processGroupId`，并依据已核对的子进程命令行处理；旧版元数据缺少该字段时，只有确认根 PID 仍是目标进程组 ID 才能用它替代。

### 4. 验证并保留诊断

确认端口释放、目标进程树退出。保留 `meta.json` 和日志用于排查；确认不再需要历史任务后，再删除对应 `<taskId>` 目录。重新进入受信任项目会话后，用 `list` 确认新状态，再按需 `start`；工具不会自动接手上个会话的服务。

## 完整参考

工具字段、结果语义、错误码和实现依据见 [run_service 服务运行参考](../skills/sharp-help/references/run-services.md)。该参考文档也随 `sharp-help` skill 分发，可在其他项目中通过 `/skill:sharp-help` 查阅。
