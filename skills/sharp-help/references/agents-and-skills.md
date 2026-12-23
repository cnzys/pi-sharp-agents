# 内置 agent 与随包 skill

本文件用于回答 pi-sharp-agents 的内置 agent_type、默认职责与工具，以及随包 skill 的用途和调用方式。以下内容是随包默认定义；用户级和受信任项目级同名 Markdown 可以覆盖实际描述、正文和工具，因此 `/agents` 与注入目录中的当前定义才是本次会话的实际状态。

## 恰好五个内置 agent_type

| agent_type | 默认职责 | 默认工具 |
| --- | --- | --- |
| `coder` | 开发、调试和修复边界明确的源代码、测试与运行配置，并运行相关验证；不顺带修改文档 | `read`、`bash`、`edit`、`write`、`grep`、`find`、`ls` |
| `explore` | 只读分析需求与项目现状、通过主 Agent 向用户澄清需求并设计可并行执行的最终执行方案；也承担代码库、日志和本地资料的只读事实检索与日志统计；不修改文件、不执行命令，默认工具不含外部检索工具 | `read`、`grep`、`find`、`ls` |
| `reviewer` | 对照 Explore 方案独立只读评审代码、文档和混合改动，给出“审核通过”或“审核不通过”结论并按归属分组问题供返工复审；检查目标偏差、确认决策与验收标准达成、事实与引用、术语一致性、功能契约和回归风险；不修改文件，仅执行只读 git 命令 | `read`、`grep`、`find`、`ls`、`bash` |
| `documentalist` | 撰写、修改、重构、审校和整理技术文档、使用手册、架构说明与知识材料；不执行命令，不修改源代码、测试或运行配置 | `read`、`edit`、`write`、`grep`、`find`、`ls` |
| `generalist` | 处理当前专业类型均不适合的通用任务 | 未声明 `tools`，沿用子进程 Pi 的 `defaultTools`；Pi 默认是 `read`、`bash`、`edit`、`write`，用户或项目设置可以改变实际默认工具 |

表中列出的是随包默认定义；某次委派的实际工具范围以注入的“当前启用的 Agent”目录中该类型的 `tools=` 与生效 agent 定义文件为准（`tools=default` 或省略 `tools` 表示沿用子进程默认工具）。外部资料调研按当前 `tools=` 选择具备相应外部检索工具的专业类型。

所有子进程都会通过 `--exclude-tools` 排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具（不得通过 shell 启动新 Pi 会话绕过禁止继续委派的限制），但**不再全局排除 `mcp__*`**。内置 MCP 扩展默认仍会加载；MCP 工具是否注册、激活声明与可调用由服务器 `exposure`、agent `tools` 列表（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。默认 `coder`、`explore`、`reviewer`、`documentalist` 的 `tools` 不含 MCP 工具、`codemode`、`tool_search`，所以默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录）；`generalist`（省略 `tools`）或显式加入相关工具的自定义 agent 可按 exposure 规则使用 MCP。权限与只读边界主要靠 `tools` 配置而非全局排除全部 MCP；显式工具列表控制工具暴露，但不构成操作系统沙箱，也不要依赖 skill frontmatter `allowed-tools` 做权限限制。

子进程不做 skill 或 context 文件隔离：子进程未传 `--no-skills` 或 `--no-context-files`，`--no-extensions` 只过滤扩展路径。用户级 skills、包通过 `pi.skills` 声明的 skills（含 `-e` 包源附带 skills）及符合 Pi 项目信任规则的项目级 skills 仍按 Pi 规则加载，子代理可用 `read` 按需读取 `SKILL.md`；context 文件（如 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`）按 Pi 规则从 agentDir 与 cwd 向上祖先目录加载，context 加载不额外检查 `projectTrusted`。skill 是指令引导而非权限沙箱，不授予也不收回工具权限。

修改任务默认按 `explore` → Worker → `reviewer` → 主 Agent 交付执行报告执行：`explore` 先分析需求与项目现状并设计执行方案，遇到歧义返回问题清单请求“替我询问用户”，由主 Agent 代 Explore 向用户询问后 resume 原 `explore` 直至方案明确；“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称（不是 `agent_type`），尽可能按清晰边界拆成独立小任务并行执行（不为拆分而拆分，有依赖分批串行）；首次新建 `reviewer` 须单独成批调用（subagent_arr 只含这 1 个任务，不与其他任务或其他首次审核 reviewer 混批），并在 prompt 中附 Explore 最终方案原文文件路径（output_file）与关键验收摘要、改动范围与验证结果，由 Reviewer 用 read 读全原文再审，不通过时 resume 原 Worker 修复再 resume 原 `reviewer` 复审，明确审核通过后主 Agent 才交付执行报告。纯读取、检索、解释、日志统计和只读调研只做只读委派并由主 Agent 汇总，不创建 Worker、不追加 `reviewer`，`explore` 对纯事实检索直接返回事实。外部资料调研不能交给没有外部工具的 `explore`，应根据目的选择有相应工具的专业类型；没有合适类型时才使用 `generalist`。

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
