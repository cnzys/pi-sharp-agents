# pi-sharp-agents

pi-sharp-agents 是一个 Pi 扩展。它让主模型通过 `Agent` 工具委派独立子任务，并在每次调用中显式选择 agent 类型、精确的 `provider/modelId` 和推理强度。扩展负责校验配置、执行子进程、持久化会话和回收结果，不会静默更换模型或自动升级任务难度。

## 功能

- 支持单个委派，以及一次调用提交多个相互独立的任务并行执行；`subagent_arr` 可混合新建与 resume 任务，也支持纯新建或纯 resume 数组。
- 禁止 subagent 继续委派：子进程代码会排除委派工具，系统提示明确禁止，`Agent` 工具执行层也会拒绝嵌套调用。该限制不是操作系统沙箱，无法阻止拥有 shell 的 agent 主动启动独立 Pi 进程。
- 支持通过稳定的 `agent_id` 恢复已经结束的子会话；resume 只返回本轮新增结果，并沿用创建时的 agent、模型和 thinking 配置。
- 内置 `coder`、`explore`、`reviewer`、`documentalist` 和 `generalist`，并加载用户级和受信任项目级的自定义 agent。
- 直接读取 Pi 当前可用模型和 `/scoped-models` 范围。模型池配置含任何条目时，把已配置的精确 `model + thinking` 组合作为新建委派候选；模型池配置为空时，只允许符合条件的主 Agent 精确组合回退。目录逐项展示来源、label、模态与运行时强度上限，已配置组合还展示难度数组和从用户级能力文件派生的标志性能力；难度数组按配置顺序显示为 `difficulty=L1,L2`，单元素显示为 `difficulty=L1`。
- 为每个 agent 保存不可变的提示词、工具、模型和推理强度快照。父会话分支恢复历史 agent 时复制子会话，避免并发写入同一文件。
- 使用会话级并发池，支持排队、取消、超时、部分失败和每任务输出限制。
- 在 `Agent` 工具行中显示状态、模型与推理强度、执行时间、输出速度、缓存比例和上下文占用；展开视图保留 prompt、工具活动、输出和诊断。
- 提供 `/scoped-agents` 和 `/agents` 命令，并包含 `sharp-log-exploration` 日志探索 skill、`sharp-write-model-pool` 模型池配置 skill，以及 `sharp-help` 当前扩展使用帮助 skill。
- 子进程默认禁用第三方和自动发现的扩展，Pi 1.10.0 的四个内置扩展始终自动加载；可通过用户级 `[subagent].extensions` 白名单按需补充本地路径或包源。新建和 resume 都使用当前白名单，修改后执行 `/reload` 才会影响后续任务。
- 自定义 provider、`model-calibrate`、`pi-rewind` 等第三方扩展不会默认继承；模型、provider 或工具依赖扩展时，必须显式加入白名单。

本扩展不提供后台委派、运行中 steer、直接聊天、`SubagentWorkflow`、worktree 隔离或底部运行时面板。

## 默认委派工作流

修改任务默认按 `explore` → `Worker` → `reviewer` → 主 Agent 交付执行报告执行，完整链路为：用户 ↔ Explore（方案/提问澄清）→ Worker 并行或分批执行 → Reviewer 携带 Explore 方案审核 →（不通过则 resume 原 Worker 修复、再 resume 原 Reviewer 复审）→ 审核通过后由主 Agent 向用户交付执行报告。

Explore 阶段：`explore` 在修改任务中承担类似 Plan 模式的只读需求分析与方案设计，结合用户目标与项目现状产出执行方案。遇到需求不明确、模糊、冲突或关键取舍时，`explore` 把问题清单作为本轮结果返回并请求“替我询问用户”；主 Agent 代为向用户询问（有 `ask_user_question` 工具时优先使用结构化提问），不自行替用户做需求决策，拿到答复后 resume 原 `explore`（提供本轮新 `label`、真实 `resume` 即原 `agent_id` 和含用户答复的自包含 `prompt`），可多轮反复直到形成明确的最终执行方案。问题清单与执行方案都不是给用户的最终答复：前者供主 Agent 代 Explore 向用户询问，后者用于派发 Worker。主 Agent 不亲自制定方案替代 `explore`，不得因任务小或信息看似充分而跳过 `explore` 或亲自修改。

Worker 阶段：“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是 `agent_type`，调用 `Agent` 工具时 `agent_type` 必须填写精确的 `coder`、`documentalist` 等已启用类型（严禁传 `agent_type="Worker"`）。Explore 设计方案与主 Agent 派发 Worker 时，都尽可能把大任务拆成多个独立小任务交给多个 Worker 并行执行，但不要为了拆分而拆分：子任务须职责与文件边界清晰、无共享可变状态、无同批文件冲突、无前后输出依赖。彼此独立的子任务放在同一 `subagent_arr` 并行派发；有依赖或会修改同一文件的子任务分批串行执行。

Reviewer 与交付阶段：所有修改完成并由 Worker 自检后必须委派 `reviewer` 固定收尾审核。首次审核新建 `reviewer`，prompt 必须完整附上 Explore 的最终执行方案（含用户目标、确认决策、范围约束、任务拆分与验收标准）以及本次改动范围与已有验证结果；Reviewer 以方案目标、确认决策、范围和验收标准为核心审查依据。`reviewer` 不通过或列出待修复问题时，主 Agent 按问题归属 resume 原 Worker（附具体问题、方案要求与验收标准，让其修复并重新自检），再 resume 原 `reviewer`（附修复说明与新验证结果）复审；多个互不冲突的原 Worker 可同批 resume，但同批不得重复 resume 同一 `agent_id`。只有 Reviewer 明确给出“审核通过”结论后，主 Agent 才向用户交付任务执行报告（包含完成内容、改动摘要、验证与评审结论、遗留问题等）。主 Agent 不亲自修复，也不另建 agent 取代仍可 resume 的原 Worker 或原 `reviewer`。

纯读取、检索、解释、日志统计和只读调研请求只进行只读委派并由主 Agent 汇总回答，不创建 Worker 或实现 agent，也不追加 `reviewer`；`explore` 对纯事实检索、代码定位和日志任务直接返回可核验事实，不强行输出执行方案或发起需求追问。`explore` 只有 `read`、`grep`、`find`、`ls`，承接代码库、日志和本地资料探索及修改任务的需求分析与方案设计。外部资料调研也必须委派，根据任务目的选择具备相应工具的专业 agent，没有合适专业类型时才使用 `generalist`，不得交给 `explore` 或由主 Agent 亲自调研；修改任务涉及外部资料时，额外调研不能取代 `explore` 的需求与方案职责。`reviewer` 统一审核代码、文档和混合改动；文档评审覆盖事实准确性、引用或依据、术语一致性、跨文档一致性及目标偏差。

`SKILL.md`、`.doc/` 下的 Markdown 文档、`README.md`，以及其他以文档内容为交付物的撰写、修改、重构或审校任务，都必须委派 `documentalist`。文件位于代码仓库、含有 frontmatter 或代码示例，不改变其文档任务性质。`coder` 只负责源代码、测试和运行配置；混合任务拆分给 `coder` 与 `documentalist`，纯文档任务不创建 `coder`。只读文档审校仍使用 `documentalist`，但没有文件修改时不进入修改和评审环节。

同一独立任务的后续零碎探索、同角色改动和复审，优先 resume 对应的原 subagent，以保留独立上下文；全新独立任务或失败处理规则要求新建时才新建相应 subagent。resume 不可用或必须更换配置时，按失败处理规则新建并传递旧任务的 handoff。

同一轮已经确定且彼此独立的 create/resume 任务，应尽可能收集到同一个 `subagent_arr`，只调用一次 `Agent`，让界面把该批任务显示为一棵多节点树。不要按角色或模型组合拆成多次单任务调用；存在结果依赖、需要串行返工或需要对同一 agent 连续 resume 时，按依赖顺序分次调用。

## 子代理实现方式

Pi 子代理有两种可选实现：通过 SDK 在同一 Node/Bun 进程内创建多个独立会话，或为每次委派启动独立 Pi 子进程。官方 SDK 适合进程内 Node/Bun 集成，RPC 适合子进程隔离、跨语言以及 IDE 或自定义客户端；官方 `examples/extensions/subagent/` 示例采用独立 Pi 子进程。

| 维度 | 进程内独立会话 | 独立 Pi 子进程 |
| --- | --- | --- |
| 进程边界 | 与宿主共享 Node/Bun 进程，会话上下文独立 | 每次委派创建独立操作系统进程 |
| 启动成本 | 无需重复启动进程，通常较低 | 需要启动 Pi 并加载运行时和扩展，成本较高 |
| 扩展加载 | 由宿主通过 SDK `ResourceLoader` 配置；以 pi-subagents 0.91.0 为例，前台子代理在父进程内运行且不加载 ambient extensions | 由父进程显式启动；pi-sharp-agents 先传 `--no-extensions`，再用 `-e` 加载内置扩展和用户白名单，不继承自动发现的第三方扩展 |
| 隔离性 | 会话相互独立，但共享进程内存和运行时 | 进程边界隔离更彻底 |
| 通信方式 | 直接调用 TypeScript 方法并订阅事件 | 一次性 JSON mode：stdin 写入普通 prompt 文本，stdout 输出 JSONL 事件；长驻 RPC：stdin/stdout 双向传输 JSONL 命令、响应和事件 |
| 适用场景 | Node/Bun 进程内紧密集成、低启动开销 | 进程隔离、跨语言、IDE 或自定义客户端 |

当前 pi-sharp-agents 选择独立 Pi 子进程。`src/process-executor.ts` 通过 `nodeSpawn` 启动 Pi，参数包含 `--mode json -p`，将普通 prompt 文本写入 stdin，并从 stdout 解析 JSONL 事件。子进程先通过 `--no-extensions` 禁用发现、配置和内置扩展，再显式用 `-e` 加载保留的内置扩展及 `[subagent].extensions` 白名单。每个 agent 使用独立会话存储；普通 resume 复用该 agent 的 session ID 和会话文件，跨父会话 fork/clone 恢复时才创建新会话文件。这里的“前台”仅表示 `Agent` 工具等待子进程完成并返回结果，不表示进程内会话。

该方案的优点是隔离彻底，并接近官方 subagent 示例；缺点是每次启动进程和加载扩展都有额外成本。独立子进程不是唯一官方推荐方式：进程内 Node/Bun 集成优先使用 SDK；一次性子进程可采用 JSON mode 获取结构化事件流，长驻 RPC 则用于双向控制及跨语言集成。

## 环境与安装

需要 Node.js 22.19 或更高版本，以及与扩展 API 兼容的 Pi。当前开发和测试基线是 Pi 1.10.0。

从本地目录安装：

```bash
pi install .
```

开发时可以直接加载入口：

```bash
pi -e ./src/index.ts
```

`Agent` 工具名与 pi-subagents 冲突。本扩展以替换 pi-subagents 为目标，不要同时启用两者；安装后可以通过 `pi config` 禁用另一个扩展。

## 已适配扩展

以下是本扩展与可选第三方扩展的适配情况，二者均不是随包依赖。

- **npm:pi-rewind（本机验证版本 0.5.1）**
  - `src/constants.ts` 定义 `PI_REWIND_DISABLED`；`src/process-executor.ts` 为子进程注入 `PI_REWIND_DISABLED=1`，并在 `--no-extensions` 之后用 `-e` 显式加载内置扩展及白名单扩展。
  - `test/process-executor.test.ts` 覆盖环境变量注入和白名单转 `-e` 参数。检查点协调详见下一节。
- **npm:pi-tidy（本机验证版本 0.14.2）**
  - 仓库没有专用集成代码或依赖，适配主要依赖标准 Pi 工具渲染协议：`src/tool.ts` 通过 `renderCall`/`renderResult` 接入 `src/renderer.ts`。
  - `src/renderer.ts` 输出单行摘要和树形任务列表，保留模型 ID 内部斜杠，并使用每 80ms 推进一次、结束后清理的 braille spinner；`test/renderer.test.ts` 覆盖摘要格式、窄屏截断、spinner 推进与清理。
  - 仓库外的用户级 `settings.json` 可通过 `tidy.alwaysShowTools` 包含 `edit`、`write`、`Agent`，在折叠工具组时保留 Agent 工具框。这是用户手动配置，不随 npm 包分发，也不是本项目自动安装或写入的默认配置。

## 代码检查点与 pi-rewind

`pi-rewind` 保存的是代码文件检查点，不是对话检查点。主 Agent 每轮结束时会为该轮涉及的文件改动创建检查点，因此回退粒度通常是一轮委派或一轮主 Agent 操作，而不是每次子代理工具调用。

当前 `pi-rewind` 只将 `write`、`edit` 和 `bash` 识别为修改文件的工具，不将 `Agent` 识别为修改工具。因此，如果主 Agent 某一轮只调用了子代理，轮末不会生成新的检查点；回退会使用更早的主会话检查点，粒度更粗，也可能同时回退该检查点之后的其他改动。如果同一轮主 Agent 还执行了 `write`、`edit` 或 `bash`，轮末检查点会包含子代理完成后的最终文件状态。

当子进程中的 `pi-rewind` 识别 `PI_REWIND_DISABLED=1` 时，子 Agent 不会创建自己的检查点。`pi-rewind` 属于第三方扩展，默认不会在子进程加载；如需加载，必须显式加入 `[subagent].extensions`。即使加入白名单，子进程启动时仍会设置 `PI_REWIND_DISABLED=1`，用于提示兼容的 `pi-rewind` 实现不要在子代理会话中创建检查点，避免共享仓库中的检查点不断累积，也避免每次主会话启动加载大量无关检查点。对话历史和子会话恢复记录仍由本扩展独立保存，不受该设置影响。

`PI_REWIND_DISABLED=1` 只是本扩展注入的环境变量，不会修改 `pi-rewind` 自身的行为。只有识别该变量的版本或自定义实现才会据此禁用检查点；如果白名单中的 `pi-rewind` 忽略该变量，子代理仍可能创建检查点。

## 配置

用户级配置位于 `getAgentDir()/sharp-agents/`。扩展沿用这里的 `config.toml`，不新增 `settings.toml`：

```text
config.toml
model_pool.toml
model-candidates.toml
model-capabilities.toml
```

受信任项目可以在 `.pi/sharp-agents/` 中提供 `config.toml` 和 `model_pool.toml`。项目级 `config.toml` 可以覆盖执行参数，但不能包含 `scoped_agents` 或 `subagent` 表。项目级模型池配置按完整表键（等于派生 label）覆盖用户级条目；合并后再次校验 label 和规范化 `model + thinking` 唯一性。`model-candidates.toml` 和 `model-capabilities.toml` 只位于用户级目录，不支持项目级覆盖。候选排除文件只供配置 skill 使用；能力文件同时供配置 skill 和扩展运行时读取。

从示例开始：

```bash
mkdir -p ~/.pi/agent/sharp-agents
cp examples/config.toml ~/.pi/agent/sharp-agents/config.toml
cp examples/model_pool.toml ~/.pi/agent/sharp-agents/model_pool.toml
cp examples/model-candidates.toml ~/.pi/agent/sharp-agents/model-candidates.toml
cp examples/model-capabilities.toml ~/.pi/agent/sharp-agents/model-capabilities.toml
```

`config.toml` 的默认值如下：

| 字段 | 类型 | 默认值 | 约束 |
| --- | --- | --- | --- |
| `version` | integer | `1` | 通用配置保持 v1 契约，只接受 `1` |
| `execution.max_tasks_per_call` | integer | `8` | `1..8` |
| `execution.max_concurrency` | integer | `4` | `1..8`，所有 `Agent` 调用共享上限 |
| `execution.task_timeout_sec` | integer | `900` | `1..86400` |
| `execution.agent_scope` | string | `"user"` | `"user"`、`"project"`、`"both"` |
| `execution.confirm_project_agents` | boolean | `true` | 运行项目级 agent 前请求确认 |
| `scoped_agents.enabled` | string[] | 未设置 | 省略表示全部启用；空数组表示全部禁用；只能出现在用户级文件 |
| `subagent.extensions` | string[] | `[]` | 仅用户级；支持 npm、git、HTTPS 包源和本地路径，拒绝 `builtin:` 条目 |

### 子进程扩展白名单

`[subagent].extensions` 可省略，默认是空数组。它只从用户级 `getAgentDir()/sharp-agents/config.toml` 读取，不新增 `settings.toml`。项目级 `.pi/sharp-agents/config.toml` 只要出现 `[subagent]` 表，即使表为空，也会使配置加载失败，避免项目扩大子进程的扩展权限。

默认情况下，子进程通过 `--no-extensions` 禁用发现、配置和内置扩展，再显式用 `-e` 加载 Pi 1.10.0 的四个内置扩展：`builtin:llama.cpp`、`builtin:codemode`、`builtin:tool-search`、`builtin:mcp`。它们始终自动加载，无需写入白名单；`builtin:` 条目会被拒绝。

白名单项支持以下来源：

| 形式 | 示例 | 说明 |
| --- | --- | --- |
| npm 包源 | `npm:@scope/pi-tools@1.0.0` | 按 Pi 包源规则安装或加载 |
| git 仓库源 | `git:github.com/example/pi-tools@v1` | 按 Pi 包源规则获取 |
| HTTPS 源 | `https://github.com/example/pi-tools` | 按 Pi 扩展源规则处理 |
| 本地路径 | `./extensions/local.ts`、`~/extensions/local.ts` | 相对路径以 `config.toml` 所在目录为 base；`~` 路径扩展到用户 home |

示例：

```toml
[subagent]
extensions = [
  "npm:pi-model-calibrate",
  "git:github.com/example/pi-tools@v1",
  "https://github.com/example/pi-tools",
  "./extensions/local.ts",
  "~/extensions/custom.ts",
]
```

每个白名单字符串必须已 trim，解析时去重；空字符串、仅空白、首尾空白、含换行或 NUL 的项都会使配置校验失败。`builtin:` 条目也会被拒绝，因为四个内置扩展始终自动加载，不通过白名单配置。修改文件后，先等待所有排队和运行中的任务结束，再执行 `/reload`。新名单影响后续新建和 resume，不会冻结到旧 agent record；删除扩展后，resume 可能因原 provider 或工具不可用而失败。

未配置白名单时，自定义 provider、`model-calibrate`、`pi-rewind` 等第三方扩展不会在子进程加载。如果模型、provider 或工具依赖某个扩展，必须显式加入白名单。内置 MCP 扩展仍会加载，但现有 `mcp__*` 子代理工具排除规则不变。`pi-rewind` 即使显式加入白名单，子进程仍会注入 `PI_REWIND_DISABLED=1` 信号；源码只保证注入，实际是否禁用检查点取决于 `pi-rewind` 是否识别该变量。

该行为以 Pi 1.10.0 为基线。升级 Pi 后，应检查四个内置扩展名称以及 `--no-extensions`、`-e` 的加载语义是否仍然兼容。

`model_pool.toml` 含任何配置条目时，新建委派只接受“Pi 运行时可用 ∩ scopedModels 允许 ∩ 已配置精确 model+thinking”的组合。即使当前主 Agent 的组合没有配置，也不会启用主模型回退。非空 scope 只限制基础模型；条目的 `thinkingLevel` 不是显式委派强度白名单。

合并后的模型池配置为空时，如果当前主 Agent 的 `ctx.model` 和 `ctx.thinkingLevel` 均存在，基础模型仍在 Pi 运行时可用列表与 scope 内，并且 Pi 支持该强度，扩展会把这一精确组合作为唯一新建候选。目录和 `/agents` 诊断用 `source=main-agent-fallback` 标记它，label 按模型池配置的同一规则派生，但不会虚构难度或标志性能力。请求其他模型或主 Agent 的其他强度都会被拒绝，不会自动替换。主模型运行时信息不足、不可用、超出 scope 或强度不受支持时，仍然没有可委派候选。只要存在配置条目，就恢复正常的难度与标志性能力筛选。resume 始终沿用 runtime-only 规则，不受空配置回退影响。

扩展还向主 Agent 注入独立的完整 Pi 运行时基础模型目录，逐项包含 `provider/modelId`、输入模态和 `thinking_supported`。该目录不受 scope 或模型池配置限制，只供 `sharp-write-model-pool` 展示和接受配置候选，不是委派候选。

`model-candidates.toml` 只由 `sharp-write-model-pool` 读取，扩展运行时不会读取它，因此它不会改变 `buildModelCatalog`、`resolveModel` 或 resume。`excluded_models` 对完整 `provider/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配，两者都是字符串数组。文件不存在表示没有排除项；非法 TOML、字段类型错误或读取失败会阻止 skill 写入 `model_pool.toml`。配置助手从全部运行时模型中应用这些排除规则，完整展示剩余模型及其思考强度和输入模态，并报告运行时总数、可选数和排除并集数量。示例默认不排除任何模型，见 `examples/model-candidates.toml`。

排除文件只能由用户手动调整，skill 不创建或修改它，也不修改 scopedModels。scopedModels 只影响实际委派；助手可以展示和配置 scope 外模型，但运行时若仍被 scope 排除，委派会失败，需要用户通过 `/scoped-models` 动态调整。

`model-capabilities.toml` 同时由扩展运行时和 `sharp-write-model-pool` 读取。它使用 `[models."kimi-coding/k3.1-pro"]` 这样的完整 `provider/modelId` 表键，每个条目必须包含 `signature_capabilities` 字符串数组，且不能含其他字段。运行时按完整模型精确派生内部 `signatureCapabilities`，用于委派目录和能力优先路由；用户级和受信任项目级模型池条目都使用这一来源。匹配不经过 label、简写或 thinking，同一模型的所有 thinking 条目继承同一数组。文件不存在、模型无条目或数组为空都表示运行时目录能力和配置助手展示能力为 `[]`。数组项必须非空、已经 trim 且不含换行或 NUL，空数组合法；非法 TOML、未知字段、非完整模型表键、类型或字符串校验失败会使运行时配置加载原子失败，并阻止 skill 写入模型池。配置助手展示的完整运行时候选列表会逐项列出从该文件得到的能力（包括 `[]`）并标明来源，但不会把能力写入模型池，也不接受每次手动输入能力。该文件只能由用户手动维护，全量重建不会改写它，示例见 `examples/model-capabilities.toml`。单独修改能力文件后执行 `/reload` 即可生效，不需要重建模型池；重载会取消所有排队和运行中的任务，执行前必须等待这些任务结束。

`model_pool.toml` 不设置顶层 `version` 字段，也不保存 `signature_capabilities`。每个表是一组独立配置，例如 `[models."k3.1-pro-high"]`。必填字段为 `model`、`thinking`、`difficulty`、`label`；可选的 `modalities` 默认 `["text"]`。`difficulty` 必须是非空字符串数组，例如 `difficulty = ["L1", "L2"]`；每个元素只接受精确大写 `L0`、`L1`、`L2`、`L3`，不允许空数组、重复项、空白或大小写变体。旧标量写法 `difficulty = "L1"` 不再有效。表键与 label 都等于“完整 model 去掉首个 provider/ 前缀后的 modelId + `-` + thinking”。同一模型可以有多个强度，但同一 `model + thinking` 和 label 必须唯一。旧条目中的可选 `signature_capabilities` 仍须是合法字符串数组才能兼容解析，解析后值完全忽略，不会因为该未知字段导致加载失败；`sharp-write-model-pool` 全量重建时会删除它。其他未知字段仍会使配置加载失败。通过配置助手生成时，`modalities` 取自 Pi 运行时完整输入模态，条目不得包含 `signature_capabilities`。完整示例见 `examples/model_pool.toml`。

`difficulty` 数组声明组合可承接的精确任务难度，不表示连续范围；例如 `["L0", "L3"]` 只声明 `L0` 和 `L3`，不包含 `L1`、`L2`。数组顺序只保留在目录展示中，不表示优先级，也不影响路由。`L0` 表示简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务；`L1` 是低风险、规则明确的工程任务；`L2` 需要较强推理、综合分析或架构判断；`L3` 是极高难度或风险。普通路由先选择难度数组包含任务难度的组合；没有完全匹配时，可从声明了更高难度的组合兜底，并优先最接近任务难度的更高等级。只声明更低难度的组合不能承接更高难度任务。能力文件中的 `signature_capabilities` 只记录图片识别等确有区分度的标记，不把普通任务类型当作通用能力清单，无标记时用 `[]`。任务有标志性能力需求时优先匹配能力，允许声明更高难度的组合下沉承接低难度任务（例如 `difficulty=L2,L3` 且含“图片识别”的 `k3.1-pro-high` 可承接 `L0`/`L1` 图片任务），但只含较低难度的组合不能凭标记越级承接高难度任务，也不能绕过 scope、模态或运行时强度等硬限制。

`billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels` 不是当前结构的有效字段，出现时会明确报错。无法读取、非法 TOML 或结构校验失败都会使整份配置原子失败，需要用户或开发者手动修正。配置错误时，扩展仍注入完整运行时目录供配置助手查看和用户修正，但不提供任何可执行委派候选。

用户级文件缺失且合并后的受信任项目配置也没有有效候选时，扩展才显示初始化提示。提示会说明主 Agent 回退的适用条件，并提供完整的 Pi 运行时基础模型目录，指导用户手动调用 `/skill:sharp-write-model-pool`，不会猜测难度或能力；项目-only 配置已有合法候选或主 Agent 回退有效时不显示。该 skill 只按当前结构全量重建配置，未列出的旧组合会在全量重建时删除；完整组合列表通过全部校验后，展示现有配置、完整目标、增删差异和完整 TOML 草稿，随后将完整 TOML 直接覆盖写入 `model_pool.toml`，写后重新读取、解析并做完整语义比对，不再询问或等待二次确认；用户只要求查看、讨论或生成草稿时不写入；旧条目中合法可解析的 `signature_capabilities` 数组会被忽略并移除，不阻止重建，其他无效内容仍需先手动修正。写后校验成功后，先等待所有排队和运行中的任务结束，再执行 `/reload`；重载会取消这些任务。修改能力文件后同样需要 `/reload`。

## Agent 定义

内置定义位于 `resources/agents/`。用户级定义位于 `getAgentDir()/agents/*.md`，项目级定义位于 `.pi/agents/*.md`。同名覆盖顺序是内置、用户级、受信任项目级。

```markdown
---
name: explore
description: 只读分析需求与项目现状、向用户澄清需求并设计可并行执行的方案，也承担代码库、日志和本地资料的只读事实检索
tools: read, grep, find, ls
---

你是只读探索与方案设计 subagent，在修改类任务中承担类似 Plan 模式的需求分析与方案设计职责，只读调查指定范围并返回事实、澄清问题或最终执行方案。
```

`name`、`description` 和正文必填，`tools` 可选。省略 `tools` 表示使用子进程默认工具。`model`、`thinking` 和 `thinkingLevel` 不会生效；模型和推理强度只能来自 `Agent` 调用。

项目级同名覆盖不能扩大前一层定义的工具权限。两层都省略 `tools` 时可以继续继承；两层都显式声明时，项目列表必须是前一层列表的子集。由于父会话的活动工具不等于子进程默认工具，一层省略而另一层显式声明的非对称覆盖会被保守拒绝。新发现的项目级 agent 仍按项目信任和执行确认流程处理。

## 委派任务

`subagent_arr` 是必填调用参数，数组长度为 `1` 时是单个委派，大于 `1` 时共享全局限流队列并行执行；可以只含新建项、只含 resume 项，或在同一数组中混合两种任务。每个任务必须显式提供 `mode`，严格取 `"create"` 或 `"resume"`；字段名是 `mode`，不是 `running_mode`。运行时先要求 `mode` 存在且非空，再严格检查允许值，不根据 `resume` 是否存在推断模式，不 trim，也不忽略大小写。缺失、空或非法 `mode` 都会被拒绝。没有真实现存 `agent_id` 时必须使用完整 create；严禁虚构 ID，或使用空串、`none`、`create`、`__create__`、`__new__` 等占位值。

两种模式的完整形状为：

- create：`{mode:"create",label,agent_type,prompt,model,thinking}`。
- resume：`{mode:"resume",label,resume,prompt}`。

| 字段 | 类型 | 必填模式 | 说明 |
| --- | --- | --- | --- |
| `mode` | string | create、resume | 只接受精确的 `"create"` 或 `"resume"`；不 trim、不忽略大小写，也不从其他字段推断 |
| `label` | string | create、resume | 本次运行的任务短标题；resume 必须根据本轮任务重新生成，不得沿用旧标题 |
| `agent_type` | string | create | 当前启用目录中的精确 agent 类型 |
| `prompt` | string | create、resume | 本轮完整、自包含的任务指令 |
| `model` | string | create | 精确的 `provider/modelId` |
| `thinking` | string | create | Pi 运行时支持的单值思考强度 |
| `resume` | string | resume | 此前成功运行返回且当前父会话可见的真实 `agent_id` |

`mode` 合法后，运行时按模式白名单复制到新任务数组，不修改原始输入。create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段；resume 只保留 `mode`、`label`、`resume`、`prompt`，不保留 `agent_type`、`model`、`thinking` 或未知字段。`running_mode` 不属于任何模式白名单，不能代替 `mode`。

最小新建示例：

```json
{
  "subagent_arr": [
    {
      "mode": "create",
      "label": "梳理认证模块",
      "agent_type": "explore",
      "prompt": "只读调查认证模块，返回相关文件、入口函数和调用关系，不要修改文件。",
      "model": "provider-a/small-model",
      "thinking": "low"
    }
  ]
}
```

只有上一次新建成功结果确实返回了当前父会话可见的真实 `agent_id`，才能使用该 ID resume；没有真实 ID 时必须改为完整 create。最小恢复示例中的尖括号内容必须替换为真实 ID，不得原样提交：

```json
{
  "subagent_arr": [
    {
      "mode": "resume",
      "label": "修复登录接口类型错误",
      "resume": "<从上一次成功结果复制的真实 agent_id>",
      "prompt": "根据最新类型错误继续修复登录接口。保留上一轮修改，运行受影响的类型检查，并返回本轮新增改动和验证结果。"
    }
  ]
}
```

`label` 是本次任务的短标题，应高度概括任务内容，并使用与用户输入相同的语言；中文请求使用中文标题，英文请求使用英文标题。不要复制模型池目录中的配置 label，也不要用模型名、思考强度或 `agent_type` 代替任务标题。模型池配置的派生 label 只标识模型组合，不再作为任务标题传入。

`mode` 合法后，其余允许字段中的精确空串 `""` 仍沿用兼容语义，视为未提供；`mode` 本身除外，空串会被拒绝。纯空白不归一化，其余字段沿用现有校验。按所选模式校验必填字段；create 缺字段时，错误提示给出包含 `mode` 的完整新建形状，按提示补齐字段。非空但未知或不可见的 `resume` ID 返回 `unknown_resume`，绝不自动新建；应改为使用真实 ID 续跑，或提交完整 create。

多个任务可以选择同一 `model + thinking` 组合，只要各自提供清晰且唯一的任务标题。同一 `subagent_arr` 内仍要求任务标题唯一；重复标题会返回 `invalid_request`。同批合法任务共享一次批次执行，结果顺序与原始任务数组一致；create 与 resume 混合时也保持这一顺序。创建时的标题保存在 `AgentRecord.label` 中，每次运行的本轮标题保存在对应的 `AgentRun.label` 中，并用于工具行和结果识别。

resume 沿用创建时的 agent 定义快照、工具、模型和 thinking，但会重新检查当前启用名单、当前扩展白名单、模型可用性、scoped models、Pi 对原 thinking 的支持、工作目录和项目信任。变化的是本轮任务标题：每次 resume 都把新 `label` 保存到本轮 `AgentRun`，`AgentRecord.label` 仍保留创建时的原始标题，已有历史 run 的 label 不改写。恢复只依赖 `agent_id` 查找会话，`label` 不参与会话查找；跨父会话 fork/clone 后的 resume 同样必须提供本轮新标题。扩展白名单不随旧 agent record 冻结；删除某个扩展后，resume 可能因原 provider 或工具不可用而失败。

同一批次中，不同 agent 的 resume 可以并行；同一 agent 的多轮 resume 必须串行，不能为了合并同时提交。存在结果依赖或需要根据前一个任务的结果串行返工时，也应分次调用。

后来修改模型池配置文件不会改写旧快照，也不会单独阻止 resume。需要改变执行配置时，新建 agent 并传递必要的 handoff。

模型不可用、agent 被禁用、配置损坏、超时或 provider 报错都会作为结构化失败返回。扩展不会自动重试、替换模型或把失败解释为需要升级难度。

## 命令

### `/scoped-agents`

编辑用户级 `config.toml` 中的全局 `scoped_agents.enabled`。选择全部启用时删除该字段，全部禁用时写入空数组，部分启用时保留暂时未发现的已有条目。

保存只修改磁盘，不改变当前会话已经生效的快照，也不会取消任务。执行 `/reload` 后，新名单才会影响路由目录、新建和 resume；但重载会取消所有排队和运行中的任务，因此执行前必须等待这些任务结束。

### `/agents`

在对话中添加一次性的文本诊断，包括配置路径、agent 来源和启停状态、模型范围、子进程扩展白名单、运行数量、持久 agent ID 和子会话位置。该命令不会打开常驻面板，也不能用于直接消息或脚本编排。

## 持久数据与安全

子会话、不可变提示词快照、运行记录和事件诊断保存在 `getAgentDir()/sharp-agents/sessions/` 下，并按父会话和 agent ID 分目录。普通 `/resume` 不会列出这些私有子会话。

记录会跨 `/reload` 和进程重启保留。本版本不自动清理记录；删除前请确认对应父会话分支不再需要 resume。会话和事件流可能包含敏感代码或用户内容，应限制目录访问并谨慎分享。

子进程拥有当前用户的操作系统权限，不是沙箱。工具 allowlist 只限制工具暴露；显式列表还会排除 `mcp__*`，避免 MCP 工具绕过只读边界，即使内置 MCP 扩展已加载也遵循该规则。白名单中的扩展会在子进程中执行代码，只添加审查过的来源。项目级 agent 是仓库控制的提示词，必须同时通过项目信任、配置允许范围和执行确认。不要在不可信仓库中启用项目级 agent。

## 开发与验证

```bash
npm install
npm run check
```

测试包括配置、agent 覆盖、模型目录、并发与取消、持久记录、JSONL 执行器、指标格式，以及使用本地受控 provider 的真实 Pi 子进程集成测试。真实子进程测试默认运行，不访问外部模型服务；需要只跑其他测试时，可以设置 `SHARP_AGENTS_REAL_PI_TESTS=0`。

主要模块位于 `src/`：配置和目录加载与执行管理分离，`tool.ts` 只接受显式路由结果，`execution-manager.ts` 不再根据任务内容改选模型。
