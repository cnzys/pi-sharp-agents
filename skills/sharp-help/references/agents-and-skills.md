# 内置 agent 与随包 skill

本文件用于回答 pi-sharp-agents 的内置 agent_type、默认职责与工具，以及随包 skill 的用途和调用方式。以下内容是随包默认定义；用户级和受信任项目级同名 Markdown 可以覆盖实际描述、正文和工具，因此 `/agents` 与注入目录中的当前定义才是本次会话的实际状态。

## 恰好五个内置 agent_type

| agent_type | 默认职责 | 默认工具 |
| --- | --- | --- |
| `coder` | 开发、调试和修复边界明确的源代码、测试与运行配置，并运行相关验证；不顺带修改文档 | `read`、`bash`、`edit`、`write`、`grep`、`find`、`ls` |
| `explore` | 只读分析需求与项目现状、通过主 Agent 向用户澄清需求并设计可并行执行的最终执行方案；也承担代码库、日志和本地资料的只读事实检索与日志统计；不修改文件、不执行命令，不承担外部资料调研 | `read`、`grep`、`find`、`ls` |
| `reviewer` | 对照 Explore 方案独立只读评审代码、文档和混合改动，给出“审核通过”或“审核不通过”结论并按归属分组问题供返工复审；检查目标偏差、确认决策与验收标准达成、事实与引用、术语一致性、功能契约和回归风险；不修改文件，仅执行只读 git 命令 | `read`、`grep`、`find`、`ls`、`bash` |
| `documentalist` | 撰写、修改、重构、审校和整理技术文档、使用手册、架构说明与知识材料；不执行命令，不修改源代码、测试或运行配置 | `read`、`edit`、`write`、`grep`、`find`、`ls` |
| `generalist` | 处理当前专业类型均不适合的通用任务 | 未声明 `tools`，沿用子进程 Pi 的 `defaultTools`；Pi 默认是 `read`、`bash`、`edit`、`write`，用户或项目设置可以改变实际默认工具 |

所有子进程都会排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 和 `mcp__*`，不得通过 shell 启动新 Pi 会话绕过禁止继续委派的限制。内置 MCP 扩展默认仍会加载，但它提供的 `mcp__*` 工具仍被子进程排除。显式工具列表控制工具暴露，但不构成操作系统沙箱。

修改任务默认按 `explore` → Worker → `reviewer` → 主 Agent 交付执行报告执行：`explore` 先分析需求与项目现状并设计执行方案，遇到歧义返回问题清单请求“替我询问用户”，由主 Agent 代 Explore 向用户询问后 resume 原 `explore` 直至方案明确；“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称（不是 `agent_type`），尽可能按清晰边界拆成独立小任务并行执行（不为拆分而拆分，有依赖分批串行）；首次新建 `reviewer` 必须在 prompt 中附完整 Explore 方案、改动范围与验证结果，不通过时 resume 原 Worker 修复再 resume 原 `reviewer` 复审，明确审核通过后主 Agent 才交付执行报告。纯读取、检索、解释、日志统计和只读调研只做只读委派并由主 Agent 汇总，不创建 Worker、不追加 `reviewer`，`explore` 对纯事实检索直接返回事实。外部资料调研不能交给没有外部工具的 `explore`，应根据目的选择有相应工具的专业类型；没有合适类型时才使用 `generalist`。

## 三个随包 skill

Pi 启动时只公布 skill 名称、描述和路径，任务匹配时才加载正文。`disable-model-invocation: false` 表示允许模型自动选择，并不表示每次都加载；显式 `/skill:<name>` 可以强制调用。

| skill | 用途 | 自动与手动调用 |
| --- | --- | --- |
| `sharp-log-exploration` | 只读读取、筛选和统计非格式化日志，保留关键原文、计数和时间范围；后续归因和解释交给调用方 | 允许自动加载；也可显式调用 `/skill:sharp-log-exploration` |
| `sharp-write-model-pool` | 从完整运行时模型和两个辅助文件生成配置草稿，读取、严格校验并展示能力；完整组合列表通过全部校验后直接展示草稿与差异，将完整 TOML 直接覆盖写入 `model_pool.toml`，写后重新读取、解析并做完整语义比对，不再询问或等待二次确认，不写入 `signature_capabilities` | 禁止自动调用，只能由用户显式执行 `/skill:sharp-write-model-pool`；写后校验成功后执行 `/reload` |
| `sharp-help` | 提供当前扩展的委派、路由、配置、agent、skill 和命令帮助 | 允许自动加载；也可显式调用 `/skill:sharp-help`，或在命令后追加具体问题 |

`sharp-write-model-pool` 是全量重建流程，不是增量追加。它只写模型池，不创建或修改 `model-candidates.toml`、`model-capabilities.toml`，也不修改 scopedModels 或 scopedAgents。`model-capabilities.toml` 同时供该 skill 读取、严格校验和展示，也供扩展运行时读取并派生委派目录中的能力；能力仍由用户手动维护。旧模型池条目的 `signature_capabilities` 会被忽略，并在全量重建时删除。模型池或能力文件写入成功后都需要 `/reload` 才会重新加载当前扩展配置。

新增或修改已发现的 skill 后，执行 `/reload`；如果 Pi 没有重新扫描到新资源，重启 Pi 并检查启动诊断和对应的 `/skill:<name>` 命令。

凡需执行 `/reload`，都先等待所有排队和运行中的任务结束；重载会取消这些任务。
