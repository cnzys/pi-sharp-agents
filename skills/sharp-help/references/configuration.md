# 配置参考

本文件用于回答 pi-sharp-agents 的配置路径、字段、合并、scope、子进程扩展白名单和自定义 agent 问题。阅读者只需知道扩展已经安装，不需要读取仓库源码或其他帮助文件。

## 1. 确认实际路径

下文的 `<agent-dir>` 是 Pi 实际 agent 目录。执行前通过 Pi 的 `getAgentDir()`、当前配置中已显示的路径或 `PI_CODING_AGENT_DIR` 确认，不要假定所有用户都使用同一路径。默认是 `~/.pi/agent`；Windows 默认示例是 `C:/Users/<用户>/.pi/agent`。

用户级文件如下：

```text
<agent-dir>/sharp-agents/config.toml
<agent-dir>/sharp-agents/model_pool.toml
<agent-dir>/sharp-agents/model-tag.toml
<agent-dir>/sharp-agents/calibrate/<编码后的 model.id>.toml
```

受信任项目可以提供：

```text
<项目>/.pi/sharp-agents/config.toml
<项目>/.pi/sharp-agents/model_pool.toml
```

项目级文件只在项目受信任时读取。标签文件 `model-tag.toml` 只有用户级形式，不支持项目级覆盖。`[subagent]`、`[scoped_agents]` 和 `[model_pool]` 只能出现在用户级 `config.toml`；项目级文件只要出现其中任一表，即使表为空，也会使配置加载失败。

手动修改运行配置、模型池、标签文件、子进程扩展白名单或自定义 agent 后，先等待所有排队和运行中的任务结束，再执行 `/reload`。保存文件本身不会取消任务，也不等于当前会话已经重新加载；`/reload` 会取消所有排队和运行中的任务。例外：内置模型校准文件 `calibrate/*.toml` 每次运行前都会重新读取，保存后下一次运行即生效，无需 `/reload`（见第 10 节）。

## 2. 运行配置与辅助文件的边界

扩展运行时直接读取用户级和受信任项目级的 `config.toml`（含用户级 `[model_pool]`）、`model_pool.toml`，用户级的 `model-tag.toml`，以及内置、用户级和受信任项目级的 agent Markdown；其中 `[subagent]`、`[scoped_agents]` 和 `[model_pool]` 表仅允许用户级配置。运行时按完整 `provider/modelId` 从 `model-tag.toml` 精确派生内部 `tags`，用于委派目录和标签筛选路由。

`[model_pool]` 的排除项虽然由运行时 `loadConfiguration` 读取和校验，但运行时不用排除项过滤候选：它们不影响 `buildModelCatalog`、`resolveModel`、resume 或 scope，仅供 `sharp-write-model-pool` 构建候选时过滤。`model-tag.toml` 同时供扩展运行时和 `sharp-write-model-pool` 读取。

内置模型校准文件 `sharp-agents/calibrate/*.toml` 由独立的内置校准入口读取（主进程经 `package.json` `pi.extensions` 加载 `./src/calibrate-extension.ts`，子进程由 `src/process-executor.ts` 自动追加 `-e`），不经过 `config.toml` 或 `model_pool.toml` 的快照加载流程；它只向系统提示词写入或删除 `model_calibrate` section。

### 2.1 系统 section、缓存与刷新边界

主扩展每次 `before_agent_start` 按固定顺序写入四个命名 section，Pi 分别包装为 `<sharp_agents>`、`<sharp_agents_agents>`、`<sharp_agents_models>`、`<sharp_agents_runtime_models>`。四个键始终非空、不删除：

| section 键                    | 固定内容                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sharp_agents`                | 纯静态 routing 契约，不含动态 agent、模型目录、配置路径、初始化状态或错误文本                                                                                     |
| `sharp_agents_agents`         | `## 当前启用的 Agent`，仅列当前 `scopedAgents` 允许的类型                                                                                                         |
| `sharp_agents_models`         | `## 当前可用模型（委派候选）`；配置失败时明确无候选，初始化提示只附在本 section 末尾                                                                              |
| `sharp_agents_runtime_models` | `## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）`，完整运行时模型不受 scope 或模型池限制，逐项的 `thinking_supported` 只供配置助手使用，不是委派候选 |

动态字段在写入 XML section 前压平换行并转义 `|`、`&`、`<`、`>`，防止 description、tags、label 或错误文本伪造闭合标签。agent 按 `name` 码点排序；候选模型按完整 `provider/modelId`、固定 thinking 顺序（`off,minimal,low,medium,high,xhigh,max`）和 label 码点排序；运行时模型先按 provider、再按 id 码点排序。因此目录文本不依赖 TOML 键序、`getAvailable()` 返回顺序或 agent 插入顺序。

扩展每次运行都写入四个 section 的当前完整期望值，Pi 按 transcript 中的 section 名 diff，只追加变化 section 的 patch。扩展不返回 `systemPrompt`、不设置 `forceSystemPrompt`、不改写 `sections.preamble`，也不用内存 `lastSent` 跳过赋值，以免 compaction、分支切换或恢复会话后提示词与模型实际状态不一致。原生支持 mid-conversation system 消息的模型只收到变化 patch；不支持的模型（如 Gemini、Bedrock Converse 折叠路径）会把 system 消息折叠回 leading prompt，仍可能缓存 miss。静态 section 在前、动态 section 在后只能尽量保持未变前缀并减少 patch，不能保证所有 provider 缓存命中。

`skills` 继续使用 Pi 原生 `skills` section。扩展只对 `systemPromptOptions.skills` 做按 `skill.name`、再按 `skill.filePath` 码点排序的浅拷贝新数组，保留 `disableModelInvocation` 项交给 Pi 过滤，不写 `sections.skills`。新增或修改 skill 后按 Pi 规则 `/reload`；若未重新扫描，重启 Pi 并检查启动诊断与 `/skill:<name>`。

磁盘与运行时刷新必须区分：

- `model_pool.toml`、`model-tag.toml`、`config.toml`、自定义 agent Markdown 和 `scoped_agents` 都是会话快照。修改磁盘后先等待所有排队和运行中的任务结束，再手动 `/reload`；重载会取消这些任务。
- live 的 `scopedModels`、`modelRegistry.getAvailable()`、当前主模型和 thinking 在下次 run 自动重新计算，并只 patch 发生变化的对应动态 section；这不会重新读取磁盘模型池或 agent 文件。
- 模型池配置快照与工具执行时的模型/scope getter 使用同一当前状态，避免“目录已刷新但 execute 仍用旧快照”的不一致。
- `Agent` 工具的 `description`、`parameters` 也随请求发送并占用 token。模型调用前依赖工具 `description`、schema 字段 `description` 和 `promptSnippet`，运行期纠错看返回 `content`；精简收益来自去重，不是把长文原样从 system 搬到工具声明。
- `model_calibrate` 是独立 section，每次 run（含 resume）重读当前模型的校准文件，保存后下次运行生效、免 `/reload`。四个委派 section 的调整不改变该机制；用户校准片段继续生效，应避免写入与常驻契约冲突的冗余规则。

辅助配置的变化不会自动改写模型池。修改 `config.toml` 的 `[model_pool]` 排除项后，需要重新调用 `/skill:sharp-write-model-pool` 全量重建模型池，并在所有任务结束后执行 `/reload`（`/reload` 会取消所有排队和运行中的任务）。仅修改 `model-tag.toml` 后只需执行 `/reload`，不需要为此重建模型池；运行时和配置助手都会读取新标签。

## 3. config.toml

用户级配置先应用于默认值，受信任项目级配置再覆盖它显式给出的 `execution` 字段。未给出的字段保留用户级值或内置默认值。`scoped_agents`、`subagent` 和 `model_pool` 只能出现在用户级文件；项目级文件只要含其中任一表，即使表为空，也会使整份配置加载失败。

| 字段                               | 类型     | 默认值   | 取值与校验                                                                                                                                                                                                   |
| ---------------------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`                          | integer  | `1`      | 可省略；出现时只能是整数 `1`                                                                                                                                                                                 |
| `execution.max_tasks_per_call`     | integer  | `8`      | `1..8`；限制一次 `Agent` 调用的任务数，工具本身也最多接受 8 项                                                                                                                                               |
| `execution.max_concurrency`        | integer  | `4`      | `1..8`；所有 `Agent` 调用共享的并发上限，其余任务排队                                                                                                                                                        |
| `execution.task_timeout_sec`       | integer  | `900`    | `1..86400`，单位为秒；任务执行超时限制                                                                                                                                                                       |
| `execution.agent_scope`            | string   | `"user"` | 只能是 `"user"`、`"project"`、`"both"`；控制自定义 agent 的发现层级，内置 agent 始终保留                                                                                                                     |
| `execution.confirm_project_agents` | boolean  | `true`   | 运行项目级 agent 前是否请求确认；`false` 不绕过项目信任或 `agent_scope`                                                                                                                                      |
| `scoped_agents.enabled`            | string[] | 未设置   | 仅用户级；元素必须是非空字符串，解析时 trim 并去重                                                                                                                                                           |
| `subagent.extensions`              | string[] | `[]`     | 仅用户级；支持 npm、git、HTTPS、`file://` 本地文件 URL 和本地路径；`builtin:`、其他协议及 SCP `git@host:` 写法在配置加载时使整份配置原子失败；每项必须是已 trim 的非空单行字符串，解析时去重，拒绝换行和 NUL |
| `model_pool.excluded_models`       | string[] | `[]`     | 仅用户级；对完整 `provider/modelId` 做精确匹配；必须是字符串数组，每项非空、已 trim 且不含换行或 NUL；类型、取值或未知字段错误使 `loadConfiguration` 原子失败                                                |
| `model_pool.excluded_prefixes`     | string[] | `[]`     | 仅用户级；对完整 `provider/modelId` 使用 `startsWith` 前缀匹配；必须是字符串数组，每项非空、已 trim 且不含换行或 NUL；类型、取值或未知字段错误使 `loadConfiguration` 原子失败                                |

`agent_scope` 的三个值含义如下：

- `"user"`：加载内置 agent 和用户级自定义 agent，不加载项目级定义。
- `"project"`：加载内置 agent 和受信任项目级自定义 agent，不加载用户级定义。
- `"both"`：依次加载内置、用户级和受信任项目级定义。

`scoped_agents.enabled` 的省略、空数组和名单语义不同：

- 省略 `enabled`，包括省略整个 `[scoped_agents]` 表：启用所有已发现的 agent_type。
- `enabled = []`：禁用所有 agent_type；定义仍可在 `/agents` 诊断中出现。
- `enabled = ["coder", "explore"]`：只启用名单中的类型。名单可以保留暂时未发现的名称，这些名称不会凭空创建定义。
- 新建和 resume 都检查启用状态。仅保存新名单不会取消已经运行的任务；但用于应用名单的 `/reload` 会取消所有排队和运行中的任务，因此重载前必须等待这些任务结束。

完整示例：

```toml
version = 1

[execution]
max_tasks_per_call = 8
max_concurrency = 4
task_timeout_sec = 900
agent_scope = "user"
confirm_project_agents = true

[scoped_agents]
# 省略 enabled 表示全部启用；enabled = [] 表示全部禁用。
# enabled = ["coder", "explore", "reviewer", "documentalist", "generalist"]

[subagent]
# 可省略，默认 []；只允许用户级配置。
# extensions = ["npm:pi-rewind", "./extensions/local.ts"]

[model_pool]
# 可省略，默认不排除任何模型；只允许用户级配置。
# excluded_models = ["provider-a/model-one"]
# excluded_prefixes = ["provider-b/"]
```

### 模型排除配置 `[model_pool]`

`[model_pool]` 表位于用户级 `<agent-dir>/sharp-agents/config.toml`，可整体省略，默认 `excluded_models = []`、`excluded_prefixes = []`。项目级 `config.toml` 出现 `[model_pool]` 表（即使为空）即报错，使整份配置加载失败。`[model_pool]` 内未知字段、字段类型错误或非法值（非字符串元素、空串、首尾空白、换行或 NUL）同样使运行时 `loadConfiguration` 原子失败；`sharp-write-model-pool` 遇到这些情况也会报错停止，不写入 `model_pool.toml`。

运行时读取并校验这些字段，但不用它们过滤运行时候选（不影响 `buildModelCatalog`、`resolveModel`、resume）；排除项仅供 `sharp-write-model-pool` 在构建候选时过滤，skill 只读不改 `config.toml`。使用 `/scoped-agents` 保存 `config.toml` 时会保留这些字段值，但可能重排键顺序或丢失 TOML 注释。

### 子进程扩展白名单

`[subagent].extensions` 沿用用户级 `getAgentDir()/sharp-agents/config.toml`，不新增 `settings.toml`。该表可省略，`extensions` 也可省略，默认值为 `[]`。项目级 `.pi/sharp-agents/config.toml` 只要出现 `[subagent]` 表，即使表为空，也会使配置加载失败，避免仓库扩大子进程的扩展权限。

默认情况下，子进程通过 `--no-extensions` 禁用发现、配置和内置扩展，再显式用 `-e` 加载 Pi 1.10.0 的四个内置扩展：

- `builtin:llama.cpp`
- `builtin:codemode`
- `builtin:tool-search`
- `builtin:mcp`

这些内置扩展始终自动加载，无需写入白名单；`builtin:` 条目会被拒绝。四个内置扩展之后，子进程还会自动用 `-e` 加载内置模型校准入口 `src/calibrate-extension.ts`（绝对路径），再加载服务运行 companion 入口 `src/run-service-extension.ts`（绝对路径），然后才加载用户白名单项，顺序由 `Set` 去重。内置校准默认在主、子 Agent 都生效，无需也不能只靠把校准入口写进白名单来启用。校准入口是轻量独立文件，只注册 `session_start`（创建校准目录）和 `before_agent_start`（写 `model_calibrate` section），不注册 `Agent` 工具或 `/agents`、`/scoped-agents` 命令，不存在委派工具冲突。服务 companion 只注册 `run_service`，把请求转发给主会话，不启动本地服务进程，也不提供继续委派能力；它无需写入白名单。

| 来源                   | 示例                                    | 路径或解析规则                                                                                                                                                               |
| ---------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm 包源               | `npm:@scope/pi-tools@1.0.0`             | 按 Pi 包源规则安装或加载                                                                                                                                                     |
| git 仓库源             | `git:github.com/example/pi-tools@v1`    | 按 Pi 包源规则获取                                                                                                                                                           |
| HTTPS 源               | `https://github.com/example/pi-tools`   | 按 Pi 扩展源规则处理                                                                                                                                                         |
| `file://` 本地文件 URL | `file:///absolute/path/to/extension.ts` | 必须以小写 `file://` 开头且能转成绝对本地路径；用 `fileURLToPath` 转为本地绝对路径（支持 `file://localhost/`、`%20` 等编码解码），与本地路径写法一起按解析后的路径字符串去重 |
| 本地路径               | `./extensions/local.ts`                 | 相对路径以 `config.toml` 所在目录为 base，不以主会话工作目录为 base                                                                                                          |
| home 路径              | `~/extensions/custom.ts`                | `~` 路径扩展到用户 home                                                                                                                                                      |

完整示例：

```toml
[subagent]
extensions = [
  "npm:pi-rewind",
  "git:github.com/example/pi-tools@v1",
  "https://github.com/example/pi-tools",
  "file:///absolute/path/to/extension.ts",
  "./extensions/local.ts",
  "~/extensions/custom.ts",
]
```

每个条目必须是字符串，且必须已 trim；空字符串、仅空白、首尾空白、含换行或 NUL 的条目都会使配置校验失败。白名单在配置加载（`loadConfiguration`）阶段校验，支持以下 5 类来源：

- `npm:` 包源、`git:` 仓库源：原样透传（如 `git:github.com/org/repo`）。
- `https://` 来源：必须以精确小写 `https://` 开头，原样透传。
- `file://` 本地文件 URL：必须以小写 `file://` 开头且能转成绝对本地路径，用 `fileURLToPath` 转为本地绝对路径（支持 `file:///...`、`%20` 等编码字符解码、`file://localhost/...`）。
- 本地路径：相对路径以用户 `config.toml` 所在目录（`<agent-dir>/sharp-agents`）为 base 解析，`~` 展开为主目录，绝对路径原样归一；Windows `C:\`、`C:/` 盘符路径按本地路径接受。

`file://` 转换出的本地绝对路径与 `./`、`~/`、绝对路径等本地路径写法，按最终解析出的路径字符串一起规范化去重（保留首次出现顺序；不做 realpath，也不要求文件在磁盘存在）。

以下写法会在配置加载阶段直接拒绝：

- `builtin:` 条目：最先专属拒绝（原有错误提示不变），因为四个内置扩展始终自动加载，不通过白名单配置。
- `npm:`、`git:`、`https://` 以外的其他 URI scheme 及大小写、拼写变体：如 `http:`/`http://`、`ssh:`、`github:`、`HTTPS://`、`NPM:foo`、缺 `//` 的 `https:github.com/...`、单斜杠 `https:/...`、缺冒号的 `https//...`/`http//...`。
- SCP 风格 SSH 简写：如 `git@github.com:org/repo.git`、`git@host:path`；git 仓库统一写 `git:github.com/...`。
- 非 `file://` 形式或畸形的 `file:` URL：如 `file:./relative.ts`、`file:/single.ts`、带端口的 `file://localhost:99/x`、非法百分号编码 `file://%zz`、编码斜杠 `%2F` 等。要相对 `config.toml` 引用文件，请用 `./...` 本地路径。

含 scheme/SCP 歧义的裸相对路径如 `foo:bar.ts` 会被当作 `foo:` scheme 拒绝；含 `@` 的相对路径同理可能产生歧义。规避方法：写 `./foo:bar.ts` 或 `dir/foo:bar.ts`（以 `.` 或带 `/` 的路径段开头就不会误判），含 `@` 时同理写 `./a@b:c.ts` 或 `dir/a@b:c.ts`。

白名单任一条目格式错误都会使整份配置原子失败：`snapshot` 不生成，新建与 resume 在 `execute` 前直接返回 `configuration_error`，不再等到子进程启动后 exit 1。

新建和 resume 都使用当前已加载的白名单，扩展名单不会冻结到旧 agent record。修改文件本身不会改变当前运行时；先等待所有排队和运行中的任务结束，再执行 `/reload`。新名单只影响后续任务，`/reload` 会取消所有排队和运行中的任务。删除某个扩展后，resume 可能因原 provider 或工具不可用而失败。

未配置白名单时，自定义 provider、`pi-rewind` 等第三方扩展不会在子进程加载。内置模型校准入口和服务运行 companion 不受白名单控制：主进程通过 `src/index.ts` 注册 `run_service`，子进程由执行器自动加载 `src/run-service-extension.ts` 提供同名工具。`run_service` 是开发服务运行工具，不是通用后台任务；其完整参数、主会话所有权和生命周期见 `run-services.md`。如果模型、provider 或工具依赖某个第三方扩展，必须显式加入白名单。内置 MCP 扩展仍会加载，且子进程 `--exclude-tools` 对所有子进程生效、只排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具，不再排除 `mcp__*`。MCP 工具是否注册、激活声明与可调用，由服务器 `exposure`、agent `tools` 列表（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。内置 `explore`、`coder`、`reviewer`、`documentalist` 的默认 `tools` 不含 MCP 工具、`codemode`、`tool_search`，因此默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录）。省略 `tools` 的 `generalist` 或显式加入相关工具的自定义 agent 可按 exposure 规则使用 MCP。加载扩展或注册工具不等于绕过工具 allowlist；权限与只读边界主要靠 `tools` 配置，工具 allowlist 也不是操作系统沙箱。`pi-rewind` 即使显式加入白名单，子进程仍会注入 `PI_REWIND_DISABLED=1` 信号；源码只保证注入，实际是否禁用检查点取决于 `pi-rewind` 是否识别该变量。

白名单扩展会在子进程中执行代码，拥有当前用户的操作系统权限。只添加审查过的来源；白名单不是沙箱。该行为以 Pi 1.10.0 为基线，升级 Pi 后应检查四个内置扩展名称以及 `--no-extensions`、`-e` 的加载语义是否仍然兼容。

#### 子进程的 skill 与 context 文件加载

子进程不做 skill 隔离，也不隔离 context 文件。扩展给子进程传了 `--no-extensions` 和 `-e ...`，但没有传 `--no-skills` 或 `--no-context-files`；Pi 的 `--no-extensions` 只过滤扩展路径，不影响 skills 与 context 文件。

- **skills 加载**：用户级 skills、包通过 `pi.skills` 声明的 skills（含 `-e` 包源附带的 skills），以及符合 Pi 项目信任规则的项目级 skills，仍按 Pi 规则加载。项目级 skills 受项目信任约束；项目信任规则按 Pi 的发现与信任机制执行。
- **skill 调用**：Pi 在启动时只把 skill 的名称、描述和路径放入系统提示，不把完整正文放进上下文；子代理有 `read` 工具时可按需读取 `SKILL.md`。frontmatter `disable-model-invocation: false` 允许模型自动选择该 skill，`true` 时只能显式 `/skill:<name>` 调用。
- **context 文件加载**：`AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 等 context 文件按 Pi 规则从 agentDir 与 cwd 向上的祖先目录加载。context 文件加载不额外检查 `projectTrusted`，不要把它描述为只有受信任项目才加载。
- **权限与沙箱边界**：skill 是指令引导而非权限沙箱，不授予也不收回工具权限。子代理的硬工具边界由 agent `tools` 列表和 `--exclude-tools`（上述 5 个委派工具）决定。不希望子代理使用某个工具时，在 agent `tools` 中限制；不要依赖 skill frontmatter `allowed-tools` 做权限限制（Pi 会解析但忽略该字段）。

## 4. model_pool.toml

模型池不设置顶层 `version`。顶层只允许 `models` 表；空文件、没有 `models` 或空的 `models` 表都是合法的空池。每个 `models` 子表表示一个精确 `model + thinking` 组合。

| 字段         | 类型     | 必填 | 默认值与校验                                                                                                     |
| ------------ | -------- | ---- | ---------------------------------------------------------------------------------------------------------------- |
| `model`      | string   | 是   | 完整、非空、已 trim 且无换行/NUL 的 `provider/modelId`；必须有非空 provider 和 modelId，modelId 内可以继续含 `/` |
| `thinking`   | string   | 是   | 只能是 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 之一；成为候选时还须 Pi 运行时支持              |
| `level`      | string   | 是   | 模型组合等级（简称模型等级）；精确单值字符串，只接受 `M0`/`M1`/`M2`/`M3` 之一                                    |
| `label`      | string   | 是   | 非空、已 trim 且无换行/NUL；必须等于表键和下述派生 label                                                         |
| `modalities` | string[] | 否   | 默认 `["text"]`；字符串项遵循非空、trim、无换行/NUL 校验；运行目录展示它与运行时输入模态的交集                   |

`level` 表示固定 `model + thinking` 组合的模型组合等级，同一模型不同 thinking 可以配置不同等级。模型等级 `Mn`（ModelLevel N）与任务难度 `Tn`（TaskLevel N）相互区分，也不等同于 thinking：

| 模型等级 | 含义                                                                                    |
| -------- | --------------------------------------------------------------------------------------- |
| `M0`     | 几乎无思考能力的小模型                                                                  |
| `M1`     | 有一定思考能力，但参数量不大、长任务表现欠缺                                            |
| `M2`     | 主流中高档模型，bench 表现不错，长任务优于 `M1`，可胜任大多数困难任务，是模型池绝对主力 |
| `M3`     | 旗舰顶级模型，因资费/额度限制一般不轻易使用，用于拔高整个模型池的能力上限               |

任务难度 `Tn` 只描述任务本身：

| 任务难度 | 含义                                                                 |
| -------- | -------------------------------------------------------------------- |
| `T0`     | 简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务 |
| `T1`     | 风险低、规则明确或实现路径清晰的工程任务                             |
| `T2`     | 需要较强推理、综合分析或架构判断的任务                               |
| `T3`     | 极高难度或极高风险的任务                                             |

目录行展示为 `level=M2`，标签展示为 `tags=图片识别`。普通路由在硬限制过滤后的可执行已配置组合中按以下顺序选择：`Tn` 优先 `Mn`，无同级就近向上 `M(n+1)..M3`，同级和更高都没有时允许就近向下 `M(n-1)..M0` 兜底。完整偏好顺序为：

- `T0`：`M0` → `M1` → `M2` → `M3`
- `T1`：`M1` → `M2` → `M3` → `M0`
- `T2`：`M2` → `M3` → `M1` → `M0`
- `T3`：`M3` → `M2` → `M1` → `M0`

因此允许 `T3` 任务在没有可用 `M3` 时降级选择 `M2`、`M1`、`M0`，模型等级是偏好顺序而非承接准入限制，`T3` 也不限定只能使用 `M3`。“只有任务本身就是 `T3` 时，首次任务定级才能直接定为 `T3`”属于任务定级规则，不限制模型选择。同一等级内多个候选再按模态、thinking 与任务适配度选择。

标签路由先应用硬限制并筛选 `tags` 匹配的可执行已配置组合：标签匹配集合非空时，只在标签集合内按上述等级顺序选择（允许低等级标签组合兜底）；标签匹配集合为空时，才回退普通可执行已配置候选按同一顺序选择。任何选择或降级都不得绕过 scope、运行时可用性、运行时模态、组合 thinking 受运行时支持、配置存在性或 `agent_type` 等硬限制。

旧 `max_supported_task_difficulty`、旧 `difficulty` 字段（含旧难度数组和旧标量写法）、已废弃的内嵌能力字段以及 `level` 中填写的旧 L 值（如 `"L0"`–`"L3"`）均被严格拒绝，不再兼容忽略，出现会使整份配置加载原子失败；须手动迁移为 `level` 并重新按组合定级，不做自动换算。配置助手第三列也不接受旧 L 值。

表键、`label` 和派生 label 必须完全一致。派生时只移除完整 `model` 的第一个 `provider/` 前缀，再在剩余 modelId 后拼接 `-` 和 thinking。例如：

```text
model = "provider-a/org/small-model"
thinking = "low"
表键与 label = "org/small-model-low"
```

同一基础模型可以配置多个 thinking，但合并后的精确 `model + thinking` 必须唯一，label 也必须唯一。当前条目只允许上表五个字段（`model`、`thinking`、`level`、`label`、`modalities`），不得包含 `tags` 或其他额外字段。其他未知顶层字段或条目字段会使整份配置原子失败；`billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels` 等旧字段同样无效。

示例：

```toml
[models."k3.1-pro-high"]
model = "kimi-coding/k3.1-pro"
thinking = "high"
level = "M2"
label = "k3.1-pro-high"
modalities = ["text", "image"]
```

运行时读取模型池时，可选的 `modalities` 采用上表默认值。配置助手生成模型池时采用更严格的规则：`modalities` 复制该模型完整的 Pi 运行时输入模态，且不写入 `tags`。

运行时目录中的 `tags` 来自用户级 `model-tag.toml`，不是模型池字段。扩展按完整 `provider/modelId` 精确派生内部 `tags`；用户级和受信任项目级模型池条目都使用这一来源，同一模型的所有 thinking 组合继承同一个数组。

### 用户级与项目级合并

扩展先读取用户级模型池，再读取受信任项目级模型池：

- 项目条目使用不同 label 时，作为新条目加入。
- 项目条目与用户条目具有相同 label，且 `model + thinking` 也相同时，项目条目整体覆盖用户条目。
- 相同 label 对应不同 `model + thinking` 时，合并失败，不会静默改名或覆盖。
- 合并后再次检查精确 `model + thinking` 唯一性。
- 任一运行配置文件无法读取、TOML 非法或校验失败时，整次加载原子失败，没有新建或 resume 候选。

### 非空池、空池与 scope

已配置新建候选是“Pi 运行时可用模型 ∩ scopedModels 允许的基础模型 ∩ 已配置精确 `model + thinking` 且 thinking 受运行时支持”的组合。非空池指合并后存在任何有效配置条目，但其中超出 scope、模型不可用或 thinking 不受支持的条目只是孤立配置，不属于可执行已配置组合。委派候选目录逐项提供该组合精确可用的 `thinking`，不展示 `thinking_supported`；新建任务的 `model` 与 `thinking` 必须从目录的同一条候选记录精确复制，不得从运行时基础模型目录或 `thinking_supported` 自选。

只要过滤后存在至少一个可执行已配置组合，就不启用主 Agent 回退（即使主 Agent 当前组合未配置）。过滤后可执行已配置组合为空时（空池，或非空池全部条目孤立），才允许符合条件的主 Agent 精确组合回退：`ctx.model` 和 `ctx.thinkingLevel` 均存在，基础模型运行时可用且在 scope 内，并且 Pi 支持该 thinking。回退项在目录和诊断中以 `source=main-agent-fallback` 标记，label 按同一派生规则生成，但没有 `level`，也没有从 `model-tag.toml` 派生的 `tags`，不参与这两项筛选，且不能改用其他模型或主 Agent 的其他强度。配置解析失败（原子失败）时没有候选，也不启用主 Agent 回退。`excluded_models`/`excluded_prefixes` 排除项只影响配置助手，不影响运行时候选与主 Agent 回退判定。

## 5. 模型排除配置（config.toml 的 `[model_pool]`）

模型排除配置位于用户级 `<agent-dir>/sharp-agents/config.toml` 的 `[model_pool]` 表，由用户手动维护，不支持项目级覆盖。配置助手只读取它，不创建或修改 `config.toml`。运行时 `loadConfiguration` 读取并校验字段类型与取值，非法类型或非法值使整份配置原子失败；但运行时不用排除项过滤候选，因此排除项不影响 `buildModelCatalog`、`resolveModel`、resume 或 `scopedModels`，仅供 `sharp-write-model-pool` 过滤构建候选。

| 字段                | 类型     | 默认值 | 匹配规则                                             |
| ------------------- | -------- | ------ | ---------------------------------------------------- |
| `excluded_models`   | string[] | `[]`   | 对完整 `provider/modelId` 做精确匹配                 |
| `excluded_prefixes` | string[] | `[]`   | 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配 |

`config.toml` 不存在、`[model_pool]` 表不存在或字段省略时按空数组 `[]` 处理。一个模型命中任一规则就被配置助手排除；同时命中多条规则时，在排除统计中只计一次。非法 TOML、`[model_pool]` 未知字段、字段类型错误、非法值或读取失败会阻止配置助手写入模型池。

```toml
[model_pool]
excluded_models = ["provider-a/model-one"]
excluded_prefixes = ["provider-b/", "provider-a/internal-"]
```

排除配置不限制扩展运行时候选（含主 Agent 回退判定），也不改变 scope。配置助手展示所有运行时模型中未被排除的候选，因此可以展示和配置 scope 外模型；若用户不另行调整 scope，实际委派仍会拒绝这些模型。修改排除项后需重新全量重建模型池，并在所有排队和运行中的任务全部结束后执行 `/reload`（`/reload` 会取消这些任务）。

迁移说明：从使用独立排除文件的旧版本升级时，需把 `<agent-dir>/sharp-agents/model-excluded.toml` 中的 `excluded_models`、`excluded_prefixes` 手动迁入用户级 `config.toml` 的 `[model_pool]` 表，并删除该旧文件。扩展与 skill 均不再读取 `model-excluded.toml`（即使它残留乱码也不影响运行时），但用户应在迁移后删除它。若还存在更早的 `model-candidates.toml` 残留文件，同样把其中的排除字段手动合并到 `[model_pool]` 后删除旧文件。

## 6. model-tag.toml：模型标签文件

此文件同时由扩展运行时和 `sharp-write-model-pool` 配置助手读取，由用户手动维护，固定路径是 `<agent-dir>/sharp-agents/model-tag.toml`，不支持项目级覆盖。配置助手只读它，不会在全量重建时创建、改写或删除它。扩展运行时按完整 `provider/modelId` 精确派生内部 `tags`，用于委派目录和标签筛选路由；它不会自动分类任务或更换模型。

格式示例：

```toml
[models."kimi-coding/k3.1-pro"]
tags = ["图片识别"]
```

严格规则如下：

- 顶层只能有 `models` 表，每个模型条目必须是表，必须包含 `tags`，且不能含其他字段。
- 表键必须是完整、大小写敏感的 `provider/modelId`。不能按 label、裸 modelId、显示名称、模型简写或 `model + thinking` 匹配。
- 同一模型的所有 thinking 条目继承同一个数组。
- `tags` 必须是字符串数组，空数组合法；每项必须非空、已经 trim，并且不含换行或 NUL。
- 文件不存在、模型没有条目或条目为 `[]`，都表示该模型的运行时目录标签和配置助手展示标签为 `[]`。
- 非法 TOML、未知字段、非完整模型表键、错误类型、非法字符串或读取失败有两项后果：使扩展运行时配置加载原子失败，并使配置助手停止、不得写入 `model_pool.toml`。

`tags` 只记录确有区分度的标签（例如图片识别），普通任务类型不作标签，不是通用任务能力清单。配置助手展示应用模型排除规则后的完整运行时模型列表时，必须逐项显示这里得到的 `tags`，包括 `[]`，并标明该文件是标签来源。目标组合输入只接受模型简写、thinking、单个模型组合等级三列，不接受手动标签列表或逗号分隔多值，也不从旧模型池继承标签。配置助手只展示标签，不猜测模型组合等级，也不把标签写入模型池。例如 `step-5 high M2` 写盘时转换为 `level = "M2"` 标量，第三列只接受 `M0`/`M1`/`M2`/`M3` 精确单值。写后语义比对确认每个模型池条目不含 `tags` 或其他额外字段，也不把 `tags` 写进模型池与标签文件比对。

标签路由规则：先应用硬限制并筛选 `tags` 覆盖任务需求的可执行已配置组合。标签匹配集合非空时，只在该标签集合内按模型等级偏好顺序选择（`Tn` 优先 `Mn`、就近向上 `M(n+1)..M3`、再就近向下 `M(n-1)..M0` 兜底，允许低等级标签组合兜底，例如 `level=M1` 且带 `tags=图片识别` 的组合可承接 `T2` 图片任务）；只有标签匹配集合为空时，才回退普通可执行已配置候选按同一顺序选择。任务无标签需求时直接在普通可执行已配置候选中按同一顺序选择。主 Agent 回退项没有 `level` 和 `tags`，不参与上述筛选。任何等级选择、降级或标签匹配都始终不得绕过 scope、运行时可用性、运行时模态、组合 thinking 受运行时支持、配置存在性或 `agent_type` 等硬限制。

迁移说明：从旧版本升级时，把旧的模型能力文件改名为 `<agent-dir>/sharp-agents/model-tag.toml`，并把每个模型条目里的旧能力字段改名为 `tags`（值仍为字符串数组），删除旧文件；运行时和 skill 不再读取旧能力文件与旧字段名。

需要新增或修改标签时，先手动编辑此文件，再执行 `/reload`；不需要为此重建模型池。`/reload` 会取消所有排队和运行中的任务，执行前必须等待这些任务结束。若同时需要调整模型池，再调用 `/skill:sharp-write-model-pool` 全量重建 `model_pool.toml`；未列入新目标的旧组合会在全量重建时删除。该 skill 保留差异展示、直接覆盖写入和写后语义校验，但不会改写标签文件。

## 7. 模型池重建与生效

模型池统一通过 `/skill:sharp-write-model-pool` 全量重建，不把该流程当成增量追加。配置助手读取完整 Pi 运行时基础模型目录、用户级 `config.toml` 的 `[model_pool]` 排除配置、`model-tag.toml` 和现有模型池，严格校验并展示标签。目标组合按模型简写、thinking、单个模型组合等级三列提供（如 `step-5 high M2`），助手不猜测等级。完整组合列表通过全部校验后，配置助手生成不含 `tags` 的完整 TOML 草稿（每条只含 `model`、`thinking`、`level`、`label`、`modalities`），展示现有配置、完整目标、增删差异和完整草稿，随后将完整 TOML 直接覆盖写入 `model_pool.toml`，不再询问或等待二次确认。写后必须重新读取目标文件、使用 TOML 解析器解析并做完整语义比对；覆盖写入、重新读取、解析或比对失败时，不得报告成功或声称能够恢复，必须明确报告目标路径、失败阶段和需要用户手动处理的事项。任何校验失败都停止并让用户修正。用户只要求查看、讨论或生成草稿时不写入。现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty`、`level` 中的旧 L 值、已废弃内嵌能力字段或其他结构错误时，不再兼容忽略并会使运行时配置加载原子失败，需要先手动迁移为 `level` 并重新按组合定级（不自动换算），再重新执行配置流程。

写后校验成功后，先等待所有排队和运行中的任务结束，再执行 `/reload`；重载会取消这些任务。仅修改 `model-tag.toml` 后同样只需 `/reload`；修改 `[model_pool]` 排除项后需重新全量重建模型池再 `/reload`。这些磁盘文件重新进入会话快照依赖 `/reload`；已加载模型池结合 live scope、`getAvailable()` 与主模型/thinking 计算的候选展示则每次 run 重新生成，且只 patch 变化的 `sharp_agents_models`。模型池只影响新建委派；resume 沿用原模型和 thinking，忽略模型池与主 Agent 回退，但仍重新检查运行时可用性、scope 和 thinking 支持。

## 8. scopedModels 与 scopedAgents

`/scoped-models` 是 Pi 内置的交互式命令，用来调整当前模型 scope；默认修改当前会话，在选择器中按 `Ctrl+S` 可保存到 Pi 设置。Pi 的启动参数 `--models` 和设置项 `enabledModels` 也能建立模型 scope。

对扩展而言，空 `scopedModels` 表示不限制基础模型，非空 scope 只按基础模型过滤。scope 条目附带的 `thinkingLevel` 不是新建委派的强度白名单。配置助手不调用 `/scoped-models`，也不会修改它。

`/scoped-agents` 是扩展提供的交互式 TUI 命令，用来编辑用户级 `config.toml` 的 `scoped_agents.enabled`：

- 未改动勾选（净集合未变）时保存幂等：若磁盘原本有显式 `enabled` 数组，原样写回原数组（保留原顺序和其中暂时未发现的名称），即使已知项原本全选或全不选，也不会改成省略或 `[]`。
- 原本省略 `enabled`（原本全开）时：仍全选则保持省略；取消部分勾选写选中项数组；全不选写 `enabled = []`。
- 主动全不选（原本有可见勾选、净改为全不选）时：写入 `enabled = []`，这会清空包括暂时未发现名称在内的所有名单项（`enabled = []` 表示禁用所有 agent_type 的语义不变）。
- 净变化后部分勾选时：写入合并数组，保留仍存活的未发现名称及其原相对顺序，新勾选已知类型按名称排序追加在末尾。
- 原本有 `enabled`、净变化后全选已知类型时：若合并后不含未发现名称，删除 `enabled` 转为省略（通配全开）；若仍含未发现名称，保留非空数组，不因全选已知项转为全开，也不丢失未发现名称。原本为不含未发现名称的非全量显式名单时，净改选为全选已知类型会删除 `enabled` 转为通配全开；原本已是显式全量名单时，未改动保存仍保留该显式数组，如需转为省略 `enabled` 的通配全开，可手动编辑 `config.toml` 删除该字段，或先在 `/scoped-agents` 取消一项保存、再重新全选保存。
- 非交互模式不会打开选择器，需要手动编辑用户级文件。
- 保存只修改磁盘，不修改当前已加载快照，也不会取消任务。执行 `/reload` 后新名单才影响当前会话的新建和 resume，但重载会取消所有排队和运行中的任务；执行前必须等待这些任务结束。
- `/scoped-agents` 保存时会保留 `[model_pool]` 的 `excluded_models`、`excluded_prefixes` 等字段值，但重写 `config.toml` 时可能重排键顺序或丢失 TOML 注释。

## 9. 自定义 agent Markdown

用户级定义位于 `<agent-dir>/agents/*.md`，项目级定义位于 `<项目>/.pi/agents/*.md`。扩展读取这些目录中直接存在的 `.md` 文件；项目级文件还要求项目受信任，并受 `execution.agent_scope` 控制。

```markdown
---
name: explore
description: 只读探索项目结构并返回调查结果
tools: read, grep, find, ls
---

你是项目探索 agent。只读调查指定范围，返回相关文件和未解决问题。
```

- `name`、`description` 和 frontmatter 后的正文必填且非空。
- `tools` 可省略，可写逗号分隔字符串或字符串数组。省略表示沿用子进程 Pi 的默认工具，不是继承父会话当前活动工具。
- `model`、`thinking`、`thinkingLevel` 即使出现也会被忽略并记录诊断；实际模型与强度只能来自 `Agent` 调用参数。
- 同名覆盖顺序是内置、用户级、受信任项目级，但 `agent_scope` 决定后两层是否参与发现。
- 项目级同名覆盖不能扩大前一层工具权限：两层都省略 `tools` 时可以继续省略；两层都显式声明时，项目列表必须是前一层列表的子集；一层省略而另一层显式声明时，拒绝该项目覆盖并保留前层定义。
- 新的项目级独立类型没有前层定义可比较，仍须通过项目信任、scope 和执行确认。
- 显式 `tools` 列表作为 `--tools` allowlist 传给子进程，省略 `tools` 表示沿用子进程默认工具；所有子进程都通过 `--exclude-tools` 排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具，`--exclude-tools` 不再排除 `mcp__*`。
- 子进程**不再全局排除 MCP 工具**：MCP 工具是否注册、激活声明与可调用由服务器 `exposure`、agent `tools`（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。默认四个非通用内置 agent（`coder`、`explore`、`reviewer`、`documentalist`）的 `tools` 不含 MCP 工具、`codemode`、`tool_search`，因此默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录）。`generalist`（省略 `tools`）或显式加入相关工具的自定义 agent 可按 exposure 规则使用 MCP。
- 权限与只读边界主要靠 `tools` 配置而非全局排除全部 MCP；工具 allowlist 不是操作系统沙箱，也不要依赖 skill frontmatter `allowed-tools` 做权限限制。

项目级 agent 默认在每次执行前请求确认。`confirm_project_agents = true` 时，如果当前模式无法显示确认界面，项目 agent 不能执行；设为 `false` 只跳过这次确认，不绕过其他限制。

## 10. 内置模型校准

模型校准已内置在 pi-sharp-agents 中，默认在主 Agent 和子 Agent 同时生效，不需要单独安装旧 `pi-model-calibrate` 包，也不需要把校准入口加入 `[subagent].extensions` 白名单。`src/index.ts` 在 `PI_SHARP_AGENTS_SUBAGENT === "1"` 时早退的逻辑保持不变；校准由独立入口 `src/calibrate-extension.ts` 承担。

### 加载位置与开发模式

- **主进程**：通过 `package.json` 的 `pi.extensions`（`["./src/index.ts", "./src/calibrate-extension.ts"]`）加载校准入口。
- **子进程**：子进程以 `--no-extensions` 启动，由 `src/process-executor.ts` 自动追加 `-e <calibrate-extension.ts 绝对路径>`，位置在 4 个内置扩展之后、用户 `[subagent].extensions` 白名单之前，并用 `Set` 去重。
- **开发模式**：直接运行 `pi -e ./src/index.ts` 不会自动加载包清单 `pi.extensions` 中的第二个入口。若要在开发主进程同时联调校准，需追加 `-e ./src/calibrate-extension.ts`（即 `pi -e ./src/index.ts -e ./src/calibrate-extension.ts`）；子进程的校准 `-e` 始终自动带上，不受影响。

### 文件路径与编码规则

校准文件固定放在 `<agent-dir>/sharp-agents/calibrate/<编码后的 model.id>.toml`（`<agent-dir>` 即 `getAgentDir()`）。文件名只使用当前模型的 `model.id`，不含 provider。

编码规则（逐字符处理）：

1. 若文件名整体匹配 Windows 保留名（`con`、`prn`、`aux`、`nul`、`conin$`、`conout$`、`com1`–`com9` 或带上标变体、`lpt1`–`lpt9` 或带上标变体，忽略大小写，后可跟 `.` 及后续字符）且当前字符是首字符，或当前字符是大写字母 `A-Z`、星号 `*`：编码为 `%` 加两位大写十六进制 ASCII 码（如 `F` → `%46`）。
2. 其余字符：使用 `encodeURIComponent(character)`。
3. 拼接结果末尾加 `.toml`。

常见编码示例：

| model.id         | 校准文件名                    |
| ---------------- | ----------------------------- |
| `k3.1-pro`       | `k3.1-pro.toml`               |
| `Foo`            | `%46oo.toml`                  |
| `foo`            | `foo.toml`                    |
| `con`            | `%63on.toml`                  |
| `vendor/Model:A` | `vendor%2F%4Dodel%3A%41.toml` |

### TOML 格式与主/子拼接

主/子判别仅看 `process.env.PI_SHARP_AGENTS_SUBAGENT === "1"`：等于 `"1"` 视为子 Agent，其余情况（未设置或为其他值）视为主 Agent。主 Agent 注入 `common` + `main`，子 Agent 注入 `common` + `subagent`。各键的值先 `.trim()`，非空部分用 `\n\n` 拼接后写入系统提示词的 `model_calibrate` section；拼接结果为空或校准文件不存在时删除该 section。

顶层仅允许以下三个可选键：

| 键         | 类型   | 必填 | 默认值             | 取值约束与作用                                                             |
| ---------- | ------ | ---- | ------------------ | -------------------------------------------------------------------------- |
| `common`   | string | 否   | 未设置（按空处理） | 主、子 Agent 都注入；推荐 `'''` 多行字面串，串内不可含连续三个单引号 `'''` |
| `main`     | string | 否   | 未设置（按空处理） | 仅主 Agent 注入；约束同上                                                  |
| `subagent` | string | 否   | 未设置（按空处理） | 仅子 Agent 注入；约束同上                                                  |

完整三键示例：

```toml
common = '''
通用要求：用中文回复，结论前置。
引用代码位置写到文件与函数名。
'''

main = '''
主 Agent 要求：拆分任务时保证各 Worker 文件边界不重叠。
'''

subagent = '''
子 Agent 要求：只改动分派给你的文件，遇到越界依赖时报告主 Agent。
'''
```

`'''` 多行字面串规则：开头 `'''` 后的第一个换行不计入内容；内部缩进与反斜杠原样保留，不做转义；结尾 `'''` 单独放在最后一行；内容中不得出现连续三个单引号 `'''`。只需调整某一键时保留其他键原值，不要覆盖掉其他键。

### 热更新与容错

- **免 `/reload`**：每次 Agent 运行前（`before_agent_start`）都会重新读取当前模型对应的校准文件。修改保存后下一次运行（含 resume）立即生效，无需 `/reload`；文件不存在或三键全为空/空白时会删除残留的 `model_calibrate` section。该校准 section 独立于 `sharp_agents`、`sharp_agents_agents`、`sharp_agents_models`、`sharp_agents_runtime_models`，四个委派 section 的排序与刷新调整不改变校准机制，也不修改用户校准 TOML；用户片段继续生效，应避免与常驻契约冲突的冗余规则。
- **错误容错**：出现 TOML 语法错误、未知顶层键、非 string 值（数字、布尔、数组、日期等）或根不是 table 时，扩展不会 throw 中断 Agent 运行，而是先删除 `model_calibrate` section、跳过本次校准，再通过 UI `ctx.ui.notify(..., "error")`（无 UI 时写 stderr）报告错误；相同错误消息连续出现只通知一次，文件修复后恢复正常注入。

### 旧版文件与配置工具

旧 `<agentDir>/model-calibrate/*.md` 不再被读取，旧目录仅作历史备份保留；如果仍在使用旧 `pi-model-calibrate` 包，应将其移除并避免把旧包源或旧包入口路径加入 `[subagent].extensions`，以免新旧扩展同时写 `model_calibrate` section 互相覆盖。

管理校准文件可使用随包 skill `sharp-write-model-calibrate`（frontmatter `disable-model-invocation: false`）：允许模型自动加载，也可显式执行 `/skill:sharp-write-model-calibrate`。它通过自带脚本按相同编码规则计算 `.toml` 路径。
