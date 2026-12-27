# 内置 agent 与随包 skill

本文件用于回答 pi-sharp-agents 的内置 agent_type、默认职责与工具，以及随包 skill 的用途和调用方式。以下内容是随包默认定义；用户级和受信任项目级同名 Markdown 可以覆盖实际描述、正文和工具，因此 `/agents` 与注入目录中的当前定义才是本次会话的实际状态。

## 恰好五个内置 agent_type

| agent_type | 默认职责 | 默认工具 |
| --- | --- | --- |
| `coder` | 开发、调试和修复边界明确的源代码、测试与运行配置，并运行相关验证；不顺带修改文档 | `read`、`bash`、`edit`、`write`、`grep`、`find`、`ls`、`run_service` |
| `explore` | 只读分析需求与项目现状、通过主 Agent 向用户澄清需求并设计可并行执行的最终执行方案；也承担代码库、日志和本地资料的只读事实检索与日志统计；不修改文件、不执行命令，默认工具不含外部检索工具 | `read`、`grep`、`find`、`ls`、`run_service` |
| `reviewer` | 对照已确认 Explore 方案或自包含直接局部任务契约独立只读评审代码、文档和混合改动，给出“审核通过”或“审核不通过”结论并按归属分组问题供返工复审；检查目标偏差、确认决策与验收标准达成、事实与引用、术语一致性、功能契约和回归风险；不修改文件，除只读 git 命令外不执行其他命令；任务确需时可通过 `run_service` 运行、检查或停止与当前评审直接相关的开发/测试服务，不得借此执行无关写操作或超出评审职责的命令 | `read`、`grep`、`find`、`ls`、`bash`、`run_service` |
| `documentalist` | 撰写、修改、重构、审校和整理技术文档、使用手册、架构说明与知识材料；不执行命令，不修改源代码、测试或运行配置；任务确需时可通过 `run_service` 运行、检查或停止与当前文档任务直接相关的开发/测试服务，不得借此执行无关写操作或超出文档职责的命令 | `read`、`edit`、`write`、`grep`、`find`、`ls`、`run_service` |
| `generalist` | 处理当前专业类型均不适合的通用任务 | 未声明 `tools`，沿用子进程 Pi 的 `defaultTools`；Pi 默认是 `read`、`bash`、`edit`、`write`，用户或项目设置可以改变实际默认工具 |

表中列出的是随包默认定义；某次委派的实际工具范围以注入的“当前启用的 Agent”目录中该类型的 `tools=` 与生效 agent 定义文件为准（`tools=default` 或省略 `tools` 表示沿用子进程默认工具）。agent `description` 只是主 Agent 的选路元数据，不是要求主 Agent 执行的命令。外部资料调研按当前 `tools=` 选择具备相应外部检索工具的专业类型。

`run_service` 是内置开发服务工具，主 Agent 和全部 subagent（含 `explore`、`documentalist`）都可使用。它不扩大角色边界：`reviewer` 仍只评审，不得修改文件，shell 仍只限只读 git 命令；`documentalist` 仍只处理分配的文档，不修改源代码、测试或运行配置。两者仅在任务确需时，可通过 `run_service` 运行、检查或停止与当前任务直接相关的开发/测试服务，不得借此执行无关写操作或超出角色职责的命令。四个显式声明 `tools` 的内置 agent 已在定义中列出它；执行器也会在子进程显式声明 `tools` 时自动把 `run_service` 加入 `--tools`，避免历史或自定义定义遗漏。子进程 companion 入口自动通过 `-e` 加载，无需用户白名单；服务请求由主会话执行，服务归主会话所有。该工具用于长驻开发测试服务，不是通用后台任务，完整说明见 `run-services.md`。

所有子进程都会通过 `--exclude-tools` 排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具（不得通过 shell 启动新 Pi 会话绕过禁止继续委派的限制），但**不再全局排除 `mcp__*`**。内置 MCP 扩展默认仍会加载；MCP 工具是否注册、激活声明与可调用由服务器 `exposure`、agent `tools` 列表（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。默认 `coder`、`explore`、`reviewer`、`documentalist` 的 `tools` 不含 MCP 工具、`codemode`、`tool_search`，所以默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录）；`generalist`（省略 `tools`）或显式加入相关工具的自定义 agent 可按 exposure 规则使用 MCP。权限与只读边界主要靠 `tools` 配置而非全局排除全部 MCP；显式工具列表控制工具暴露，但不构成操作系统沙箱，也不要依赖 skill frontmatter `allowed-tools` 做权限限制。

子进程不做 skill 或 context 文件隔离：子进程未传 `--no-skills` 或 `--no-context-files`，`--no-extensions` 只过滤扩展路径。用户级 skills、包通过 `pi.skills` 声明的 skills（含 `-e` 包源附带 skills）及符合 Pi 项目信任规则的项目级 skills 仍按 Pi 规则加载，子代理可用 `read` 按需读取 `SKILL.md`；context 文件（如 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`）按 Pi 规则从 agentDir 与 cwd 向上祖先目录加载，context 加载不额外检查 `projectTrusted`。skill 是指令引导而非权限沙箱，不授予也不收回工具权限。

修改任务按条件 Explore → `coder`/`documentalist` Worker →（需要时）`reviewer` → 主 Agent 交付执行报告执行。需求模糊、矛盾、边界或验收不清，存在需用户拍板的取舍，跨模块或涉及多子任务契约耦合、架构选型、根因不明的故障，或者用户明确要求先做 Explore/完整方案时，必须先委派 `explore`。只有用户已给出精确目标文件（或极小且明确封闭的文件集合）、明确行为/修改内容和可检验的验收标准，且不涉及跨模块协调、架构选型、根因不明、需求歧义/冲突或关键取舍，用户也未明确要求先做 Explore/方案时，才可直接把局部任务契约派给对应 Worker；主 Agent 不亲自写源码或文档。

是否委派 `reviewer`：
- **必须委派**：跨模块改动、行为影响较大、需求模糊、权限或安全相关，或 Worker 自检不足以覆盖风险时，必须委派 `reviewer` 审核，并在 `reviewer` 明确“审核通过”后交付。
- **无需委派**：低风险、边界明确的局部修改，Worker 自检充分并在交接中说明修改内容、验证命令与结果后，可直接交付，不强制委派 `reviewer`。
- **主 Agent 自行判断**：介于上述两者之间时，由主 Agent 判断是否需要独立检查；需要就委派 `reviewer`，不需要就跳过。

主 Agent 不增加一道实质检查：认为需要独立检查时委派 `reviewer`；决定不委派时，相信 Worker 自检与交接报告并交付，不亲自检查实际 diff 或独立复核。

首次审核新建且单独成批、Explore `output_file` / 直接局部任务契约审核依据、审核不通过后的返工与复审规则，仅在本次决定需要 `reviewer` 时适用。

Explore 路径中，`explore` 只读分析需求与项目现状并设计执行方案，遇到歧义返回问题清单请求“替我询问用户”，由主 Agent 代 Explore 向用户询问后 resume 原 `explore` 直至方案明确。“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是 `agent_type`（严禁传 `agent_type="Worker"`），尽可能按清晰边界拆成独立小任务并行执行（不为拆分而拆分，有依赖分批串行）。需要 reviewer 时，由 Worker 自检后首次新建 `reviewer` 单独成批调用（subagent_arr 只含这 1 个任务，不与其他任务或其他首次审核 reviewer 混批）。需要 Reviewer 时，首次审核依据分两种：Explore 路径的首次 reviewer 审核在 prompt 中附上 Explore 最终方案原文文件的真实绝对路径（`output_file`）、关键验收摘要、改动范围与验证结果，Reviewer 用 `read` 读全原文再审，残缺、截断或无法完整读取时不得通过；直接局部路径不得伪造 `output_file` 或写假方案 `.md`，须在自包含 prompt 中写明 `【审核依据类型】直接局部任务契约`、用户原始目标与已确认决策、精确目标文件、明确行为/修改内容、验收标准、改动范围与验证结果，关键信息缺失或矛盾时审核不通过。需要 Reviewer 且不通过时 resume 原 Worker 修复再 resume 原 `reviewer` 复审；需要 Reviewer 时，明确审核通过后主 Agent 才交付执行报告；未委派 Reviewer 时，主 Agent 直接按 Worker 自检与交接报告交付，不亲自检查实际 diff 或独立复核。纯读取、检索、解释、日志统计和只读调研只做只读委派并由主 Agent 汇总，不创建 Worker、不追加 `reviewer`，`explore` 对纯事实检索直接返回事实。外部资料调研不能交给没有外部工具的 `explore`，应根据目的选择有相应工具的专业类型；没有合适类型时才使用 `generalist`。

## 委派参数与排障参考

模型调用前以 `Agent` 工具 `description`、参数 schema 的字段 `description` 和一行 `promptSnippet` 为准；运行期纠错看工具返回 `content`，不能只看 `details`。`subagent_arr` 是唯一顶层参数，长度 `1..8`；每项显式使用精确 `mode: "create"` 或 `mode: "resume"`，不根据 `resume` 推断、不 trim、不忽略大小写，禁止用 `running_mode` 代替。

| 字段 | 类型 | 必填模式 | 约束与默认值 |
| --- | --- | --- | --- |
| `mode` | string | create、resume | 精确 `"create"` 或 `"resume"`，无默认值 |
| `label` | string | create、resume | 本轮用户语言短标题，无默认值；单行无换行/NUL，trim 后 1–80 字符。create schema 按原串 `1..80`，resume schema 只按原串 `minLength: 1`，后者由 execute 检查 trim 后长度 |
| `agent_type` | string | create | 当前启用目录中的精确类型，无默认值 |
| `prompt` | string | create、resume | 本轮完整、自包含指令，无默认值 |
| `model` | string | create | 从当前委派候选目录的同一条记录复制的精确 `provider/modelId`，无默认值；resume 继承 |
| `thinking` | string | create | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 之一，无默认值；必须精确复制同一条候选记录的 `thinking=` 值，不得从运行时基础模型目录或 `thinking_supported` 自选；resume 继承 |
| `resume` | string | resume | 当前父会话可见、非排队/运行中且有磁盘持久会话文件的真实 `agent_id`，无默认值；不得编造或使用占位 ID |

参数链路为 `prepareArguments` → Pi schema 校验 → `execute`：mode 不合法时整次调用在 execute 前被 Pi 拒绝，返回原生 `Validation failed for tool "Agent"`，不返回扩展的 `invalid_request` 数组。mode 合法后，prepare 按模式复制白名单字段，丢弃跨模式/未知字段，剔除非字符串和精确空串 `""`，不修改原对象；随后严格 schema 拒绝缺失必填字段、create label 原串超长或 thinking 非枚举。通过 schema 后，单项预检失败返回 `invalid_request` 且其他合法项继续；超过配置 `max_tasks_per_call`（且不超过 schema 的 8 项）时整批拒绝。

运行期 `kind` 与恢复方向：

| `kind` | 恢复方向 |
| --- | --- |
| `invalid_request` | 修正字段或标签；注意批次上限是整批拒绝 |
| `configuration_error` | 修正磁盘配置，等待任务结束后 `/reload` |
| `unknown_agent` | 从当前启用目录选择精确类型 |
| `agent_disabled` | 改选启用类型；用户修改磁盘启用名单后须等待所有任务结束再 `/reload`，重载会取消排队和运行中的任务，不要求模型调用交互式 `/scoped-agents` |
| `nested_delegation` | 子 agent 把后续需求返回主 Agent |
| `project_agent_denied` | 检查项目信任和执行确认 |
| `unknown_resume` | 使用真实可见 ID 或携带自包含 handoff 完整 create |
| `resume_busy` | 等待忙碌结束，同批不得重复 resume 同一 ID |
| `resume_unavailable` | 按具体原因恢复会话/快照/工作目录；需变更配置时完整 create |
| `model_unavailable` | create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`；resume 沿用原配置并检查运行时可用性/scope |
| `unsupported_thinking` | create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`；resume 必要时携带 handoff 新建 |
| `spawn_failed` | 检查 provider、扩展白名单与运行环境 |
| `provider_error` | 按 provider 错误证据排查，不自动换模型 |
| `model_mismatch` | 保留证据并排查 provider 或运行时 |
| `timeout` | 超过任务超时；若原 `agent_id` 可 resume（持久化子会话文件存在），优先用真实 `agent_id` 携带本轮新 `label` 和自包含 `prompt` resume，让原 Worker 利用已有上下文、部分结果和文件改动继续完成任务。resume 是仍受 `execution.task_timeout_sec` 约束的新运行，不是绕过超时，扩展不会自动重试；不要机械无限 resume：多次超时无实质进展、任务需要拆分、工具/环境阻塞或原配置不适用时，按证据拆分任务、修复阻塞或等待所有任务结束后修改配置并 `/reload`，需更换模型/配置时携带完整 handoff 新建。原会话不可 resume 时携带完整 handoff 新建；超时本身不是模型能力不足的证据 |
| `output_limit` | 拆分任务或要求结构化摘要 |
| `aborted` | 确认取消原因后重新委派 |
| `unknown_failure` | 依据完整失败证据报告，不猜测原因 |

## 四个随包 skill

Pi 启动时只公布 skill 名称、描述和路径，任务匹配时才加载正文。`disable-model-invocation: false` 表示允许模型自动选择，并不表示每次都加载；显式 `/skill:<name>` 可以强制调用。

| skill | 用途 | 自动与手动调用 |
| --- | --- | --- |
| `sharp-log-exploration` | 指导主 Agent 安排非格式化日志的读取、筛选与统计委派（默认委派 `explore`），汇总事实、区分已证实事实与推断并决定是否进入修复流程 | 允许自动加载；也可显式调用 `/skill:sharp-log-exploration` |
| `sharp-write-model-pool` | 从应用 `config.toml` 的 `[model_pool]` 排除项后的完整运行时模型生成配置草稿，读取、严格校验并展示 `model-tag.toml` 的 `tags`，按模型简写、thinking、单个模型组合等级三列输入（如 `step-5 high M2`）生成 `level` 模型组合等级（不猜测等级）；完整组合列表通过全部校验后直接展示草稿与差异，将完整 TOML 直接覆盖写入 `model_pool.toml`，写后重新读取、解析并做完整语义比对，不再询问或等待二次确认，不写入 `tags` | 禁止自动调用，只能由用户显式执行 `/skill:sharp-write-model-pool`；写后校验成功后执行 `/reload` |
| `sharp-help` | 提供当前扩展的委派、路由、配置、agent、skill 和命令帮助 | 允许自动加载；也可显式调用 `/skill:sharp-help`，或在命令后追加具体问题 |
| `sharp-write-model-calibrate` | 创建、查看、修改、禁用或删除内置模型校准文件 `<agent-dir>/sharp-agents/calibrate/<编码后的 model.id>.toml` 的 `common`（主子共有）、`main`（仅主 Agent）、`subagent`（仅子 Agent）三个可选 string 键；通过脚本获取编码后的 `.toml` 路径，使用 `'''` 多行字面串（不可含 `'''`），局部修改保留其他键；保存后下一次运行自动生效，无需 `/reload` | 允许自动加载，也可显式执行 `/skill:sharp-write-model-calibrate` |

`sharp-write-model-pool` 是全量重建流程，不是增量追加。它只写用户级 `model_pool.toml`，只读 `config.toml` 的 `[model_pool]` 排除配置和 `model-tag.toml`，不创建或修改 `config.toml` 与 `model-tag.toml`，也不修改 scopedModels 或 scopedAgents。`model-tag.toml` 同时供该 skill 和扩展运行时读取，扩展按完整 `provider/modelId` 派生内部 `tags` 用于委派目录与标签筛选；标签仍由用户手动维护。`config.toml` 的 `[model_pool]` 排除项仅供该 skill 过滤构建候选，不影响运行时模型目录或 resume。现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty`、`level` 中的旧 L 值或已废弃内嵌能力字段时不再兼容忽略（会导致运行时配置加载原子失败），须先手动迁移为 `level` 并重新按组合定级，不做自动换算。模型池或 `model-tag.toml` 修改后都需要 `/reload` 才会重新加载当前扩展配置；仅修改 `model-tag.toml` 后 `/reload` 即可，无需重建模型池，修改 `[model_pool]` 排除项后则需重新全量重建模型池。

新增或修改已发现的 skill 后，执行 `/reload`；如果 Pi 没有重新扫描到新资源，重启 Pi 并检查启动诊断和对应的 `/skill:<name>` 命令。

凡需执行 `/reload`，都先等待所有排队和运行中的任务结束；重载会取消这些任务。
