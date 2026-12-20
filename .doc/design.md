# pi-sharp-agents 设计草案

> 状态：讨论稿。本文只确定功能边界和核心设计，不代表相关能力已经实现。当前配置契约、字段取值和命令行为以 `README.md` 与实际代码为准。

## 1. 设计目标

pi-sharp-agents 是一个 Pi 扩展。它帮助主模型把可独立执行的子任务委派给 subagent，并依据任务性质和任务难度，为每次委派选择合适的 agent、模型和推理强度（thinking level）。

本方案采用以下职责划分：

- **主模型负责理解和决策。** 主模型分析用户需求、拆分任务、理解任务性质与难度，并从当前可用的模型池中选择模型和推理强度。
- **扩展负责提供依据并执行。** 扩展向主模型提供分类提示词和模型能力目录，校验工具参数，启动 subagent，收集进度、结果、用量和错误。
- **扩展不替主模型重新路由。** 指定模型不可用或 subagent 运行失败时，扩展返回结构化失败信息，不静默换模型，也不自动升级任务难度。
- **每个新建 agent 都使用不可变的配置快照。** 创建时指定的 agent、模型和推理强度不从 agent 定义或其他执行入口继承另一套优先级。resume 继续使用这份快照，不在恢复时重新路由。

首版必须支持单个委派、一次调用内的并行委派和已完成 agent 的恢复（resume）。并行任务共享统一的并发上限，每个任务都独立返回结果。resume 保留原子会话，用于同一任务的后续修复和补充工作。

用户始终与主模型交互。resume 是主模型对原任务发起的续跑，不是用户绕过主模型与 subagent 直接聊天的入口。本扩展也不提供 pi-subagents 的 `SubagentWorkflow`，所有执行都由普通 `Agent` 调用完成。

## 2. 已确认的关键决策

| 决策点 | 结论 |
| --- | --- |
| 委派入口 | 主模型显式调用扩展工具；扩展不拦截普通用户输入并自动接管任务 |
| 任务分析 | 主模型依据扩展注入的提示词拆分任务、理解任务性质并评估难度 |
| 模型目录 | 委派目录直接复用 Pi 当前模型列表和 `/scoped-models`，再按精确的 `provider/modelId` 合并 `model_pool.toml`；空配置时只允许符合条件的主 Agent 精确组合回退。另设完整运行时基础模型目录供配置助手使用，不作为委派候选 |
| Agent 可用范围 | `/scoped-agents` 修改用户级 `sharp-agents/config.toml` 中的全局启用名单；已开启会话需要 `/reload` 后生效，未启用会阻止新建和 resume，但不取消运行中任务 |
| 模型选择 | 主模型在调用工具时给出精确的 `provider/modelId`，扩展不使用模糊匹配 |
| 推理强度 | 主模型在每次调用中显式给出，不从 agent 文件继承 |
| 选择原则 | 先匹配标志性能力，再按任务难度与适配度选择已配置组合，不默认选择最强模型 |
| 模型失败 | 返回给主模型，由主模型判断应换同档模型、补充上下文、调整工具还是升级难度 |
| 首版执行方式 | 单个委派、并行委派和单个 agent 的 resume；每轮执行都在工具调用内等待完成 |
| 执行后端 | 使用独立 Pi 子进程和扩展私有的持久会话目录，通过 JSON 事件流回收进度和结果 |
| 恢复语义 | resume 复用原 agent 的配置快照、模型、推理强度和对话历史；换模型或升级难度时必须新建 agent |
| 交互边界 | 不提供用户与 subagent 的直接对话、运行中 steer、`@handle` 或独立聊天界面 |
| 编排边界 | 不实现 `SubagentWorkflow`，不执行模型编写的 JavaScript 编排脚本 |
| 界面边界 | 不实现底部运行时 subagent 面板；运行状态和指标只显示在对话中的 `Agent` 工具行内 |

## 3. 范围与产品边界

### 3.1 首版功能

1. 注册一个供主模型调用的 `Agent` 工具。
2. 注入任务拆分、常见任务参考、难度评估、模型选择和失败升级提示词。
3. 内置 `coder`、`explore`、`reviewer`、`documentalist` 和 `generalist`，并加载用户级和受信任项目级的自定义 agent Markdown 定义。
4. 加载并校验通用 `config.toml` 和模型池配置 `model_pool.toml`。
5. 直接复用 Pi 当前可用模型和会话模型范围（scoped models），并按精确组合合并模型池配置。
6. 支持一次执行一个任务，或一次提交多个相互独立的任务并行执行。
7. 为每个新 agent 返回稳定 ID，并持久化子会话与创建时的配置快照。
8. 支持通过 agent ID 恢复已经结束的子会话，只返回本轮 resume 新增的结果。
9. 提供排队、运行、成功、失败、取消和超时状态。
10. 在对话中的 `Agent` 工具行内流式展示各子任务的文本和工具活动。
11. 在工具行中显示实际 subagent 类型、执行时间、`tok/s`、缓存比例和当前子会话的上下文占用。
12. 为每个子任务返回独立结果；并行模式下部分失败不会抹掉其他任务的结果。
13. 支持取消运行、限制输出大小并保留失败诊断。
14. 兼容用户已经安装并启用的 pi-model-calibrate，使 subagent 按自己的实际模型获得校准；未安装该校准扩展或校准文件为空时，不影响正常委派。
15. 提供 `/scoped-agents` 命令管理全局 `agent_type` 启用名单；保存后在已开启会话中通过 `/reload` 生效。

### 3.2 首版暂不做

以下能力会显著扩大状态管理和测试范围，因此不进入首版：

- 后台委派、完成通知和跨 turn 等待仍在运行的任务；
- 并行批量 resume，以及在同一个 agent 上并发执行多个 resume；
- 简单链式依赖、流水线和定时任务；
- 自动拦截用户输入、独立路由模型或启发式分类器；
- 自动重试、自动换模型和自动升级难度；
- subagent 再次委派 subagent；
- worktree 隔离、长期 memory 和跨扩展 RPC；
- 直接继承完整父对话或自动转发父会话中的工具结果；
- 操作系统级沙箱。

除第 3.3 节明确排除的能力外，这些暂缓项可以在首版稳定后单独评估。

### 3.3 明确不提供的能力

以下三项是产品边界，不是实现排期中的暂缓项：

1. **不提供与 subagent 直接对话的功能。** 不注册 `steer_subagent`、`send_subagent_message` 等工具，不支持 `@handle` 或 mentions，不提供面向 subagent 的聊天命令、输入框或会话界面。用户只与主模型交互；主模型只能通过 `Agent` 新建任务或 resume 原任务。
2. **不实现 `SubagentWorkflow`。** 不注册该工具，不接收或执行模型编写的 JavaScript 编排脚本，也不实现其中的 `agent()`、`parallel()`、`pipeline()`、`phase()`、workflow resume、gate 和 worker VM。扩展内部的并发池只是 `Agent` 的执行细节，不是公开脚本接口。
3. **不实现底部运行时 subagent 面板。** 不在编辑器下方展示 `main` 与 agent 列表，不注册“切换 agents”或“manage”快捷键，也不通过 footer、widget 或自定义屏幕复制 pi-subagents 的运行时面板。每个 subagent 的状态只跟随对应的 `Agent` 工具调用显示在对话记录中。

`/agents` 只提供按需的文本状态查看和诊断，不打开常驻面板，也不能成为上述直接对话或脚本编排的间接入口。`/scoped-agents` 只打开临时的 Agent 启停选择界面，不显示运行时任务列表，不改变上述界面边界。如果以后要变更这些边界，需要先重新讨论产品目标和权限模型。

## 4. 参考实现得出的设计约束

### 4.1 官方 subagent 示例

官方示例位于 `packages/coding-agent/examples/extensions/subagent/`。本机安装中的对应路径见文末参考资料。

可以直接复用的做法包括：

- 每个 subagent 使用独立 `pi --mode json -p --no-session` 子进程，从而隔离上下文。
- agent Markdown 的正文作为附加系统提示词，frontmatter 提供名称、描述和工具列表。
- 从 `message_end` 事件取得权威消息，而不是把流式增量当作最终消息。
- 单个、并行和链式调用共享同一个子进程执行器。
- 并行任务使用有上限的并发池。
- 取消时保留部分输出、标准错误和已产生的用量。
- 模型可见文本有大小上限，完整细节用于界面渲染。

官方示例没有任务分类和难度路由。它允许 agent frontmatter 指定模型；本扩展有意不采用这一行为。

### 4.2 pi-subagents 0.27.0

pi-subagents 的价值主要在执行管理，而不是任务路由。当前源码没有独立的任务分类器或难度评分器。它由主模型在工具参数中选择 agent 类型，并提供会话管理、前后台执行、恢复、通知和复杂工作流。

本扩展借鉴以下设计：

- 用统一记录保存请求配置、实际配置、状态、输出、错误和用量。
- 用会话级管理器限制所有工具调用的总并发，而不是只限制单次调用内部并发。
- 区分排队、运行和终态，并保留部分结果。
- 前台调用的取消信号会传递到子任务。
- resume 只收集本轮新产生的输出，不能把上一轮答案再次当作本轮结果。
- 父会话 fork 后不能直接让两个父会话写入同一个子会话；需要按所有权复制子会话。
- 模型不存在等显式配置错误应明确报告，不能悄悄改用其他模型。

本扩展不照搬以下复杂度：

- 不实现 `SubagentWorkflow`、直接对话工具、mentions、聊天界面和底部运行时 subagent 面板；调度器与持久 memory 也不进入首版。
- 不默认回退到全权限 `generalist`。
- 不把提示词中的“只读”当作安全边界。
- 不复制不同入口各自不同的模型优先级。

### 4.3 本机 kimi-code 配置

本机 `C:\Users\cnzys\.kimi-code\SYSTEM_CN.md` 提供了可复用的主模型提示词框架：

- 主模型保留需求理解、全局规划、协调、冲突仲裁和最终验收。
- 只有边界清晰、可独立执行和可验证的子任务才适合委派。
- 风险、复杂度、上下文范围、可逆性和并行性共同影响难度。
- L1 到 L3 描述任务，不直接绑定固定模型。
- 模型不足只是失败原因之一；升级前还要检查上下文、工具和任务拆分。

本机 `C:\Users\cnzys\.kimi-code\config.toml` 展示了模型能力元数据和模型池提示词的结合方式。本扩展保留“配置描述能力，主模型作出选择”的思路，但不直接读取 kimi-code 配置，也不依赖其中的 `[secondary_model]` 配置。Pi 扩展应使用自己的配置文件和 Pi 的运行时模型目录。

### 4.4 kimi-code 的独立调用与归组显示

kimi-code 的普通 `Agent` 工具每次只创建或恢复一个 subagent。`packages/agent-core-v2/src/agent/tools/agent/agent.ts` 中的 `SubagentToolInputSchema` 接收 `prompt`、`description`、`subagent_type`、`resume`、`run_in_background` 和 `model`，没有并行任务数组。多个 subagent 可以由多个独立的 `Agent` 工具调用启动。

多个调用归组显示是 kimi-code 宿主 TUI 的能力，不是 `Agent` 工具的执行协议：

- `apps/kimi-code/src/tui/controllers/streaming-ui.ts` 的 `tryAttachAgentToolCall()` 按相同的 `turnId` 和 `step` 归组连续的 `Agent` 调用。第一个调用先显示为独立卡片；第二个调用到来时，宿主用 `AgentGroupComponent` 替换独立卡片，后续调用继续加入该组。非 `Agent` 调用会中断待归组状态。
- `apps/kimi-code/src/tui/components/messages/agent-group.ts` 中的 `AgentGroupComponent` 按 `toolCallId` 保存成员，分别更新各成员快照，并生成 `Running N agents` 或 `N agents finished` 等汇总标题。
- kimi-code 另有接收 `items` 数组的 `AgentSwarm`，它与普通 `Agent` 的多次独立调用归组是两套不同机制，不能用 `AgentSwarm` 的数组接口解释普通 `Agent` 的显示行为。

Pi 1.10.0 的公开扩展 API 不提供等价的跨调用归组入口。`dist/core/extensions/types.d.ts` 中的工具渲染上下文明确把 `args`、`toolCallId` 和 `state` 限定在当前工具行；`dist/modes/interactive/interactive-mode.js` 为每个工具调用创建独立的 `ToolExecutionComponent`，结果也按各自的 `toolCallId` 更新。官方 `examples/extensions/subagent/index.ts` 则通过单次调用的 `tasks` 数组并发执行多个子任务，再由该调用的 renderer 统一绘制。

因此，**独立启动不依赖数组，原生的单组件归组显示才依赖单次调用携带数组**。本扩展确定保留 `subagent_arr`：并行任务可在一次 `Agent` 调用中归组，并在这一个工具组件内渲染多个子任务。多个任务可以选择同一模型组合，只需为每个任务提供清晰且唯一的任务标题；不再因为模型组合相同而拆分调用。不采用多次独立调用配合共享状态模拟归组的方案，也不考虑通过修改 Pi 宿主源码实现跨调用归组。

### 4.5 pi-model-calibrate 兼容性

pi-model-calibrate 是独立的可选扩展，pi-sharp-agents 不复制其实现，也不要求用户必须安装。源码位于 `F:\project\selfp\pi-model-calibrate`。入口 `index.ts` 从 `getAgentDir()/model-calibrate` 读取校准文件；`src/model-calibrate.ts` 在每次 `before_agent_start` 时根据 `event.systemPromptOptions.model.id` 重新读取文件，并写入独立的 `model_calibrate` system prompt section。文件不存在、为空或只包含空白时表示不注入。该过程不依赖交互界面，因此可以用于 `--mode json -p` 子进程。

本扩展采用以下兼容约束：

1. **由子进程自行加载校准扩展。** 子进程沿用父进程实际使用的 Pi agent 目录和正常扩展发现机制，不添加 `--no-extensions`，也不硬编码 pi-model-calibrate 的开发目录。私有的 `--session-dir` 只保存子会话，不能替代或改变 agent 目录。校准扩展未安装时不把委派判定为失败。
2. **按 subagent 的实际模型校准。** 继续向子进程显式传递精确的 `provider/modelId`，由 pi-model-calibrate 读取当前模型对应的文件。主扩展不自行读取校准文件，也不把主 Agent 的校准文本复制到 `prompt`、agent 快照或路由提示词中，避免重复注入和主、子模型配置串用。
3. **保留独立的提示词层次。** `--append-system-prompt` 传入的 agent 配置快照形成 addendum，校准内容位于独立的 `model_calibrate` section，两者可以共存。pi-sharp-agents 不使用 `forceSystemPrompt`，也不返回整段 `systemPrompt` 覆盖结构化 sections；两个来源的指令若发生语义冲突，首版不做自动消解。
4. **校准是动态层，不进入不可变快照。** 新建和 resume 都保留 pi-sharp-agents 自己记录的 agent 正文、工具、模型和推理强度快照，但子进程每轮运行都会读取当时的最新校准文件。修改校准 Markdown 不需要重新加载 pi-sharp-agents；resume 前的校准修改会在本轮生效，因此不能承诺完整系统提示词逐字节不变。
5. **子进程标记只约束本扩展。** 该标记仅阻止 pi-sharp-agents 在子进程中重复注册 `Agent` 和注入路由提示词，不能禁用 pi-model-calibrate 或其他扩展。
6. **保留校准扩展现有的匹配边界。** 校准文件名只由 model ID 决定，不包含 provider，也不区分推理强度。相同 model ID 即使属于不同 provider，也会共用校准文件；pi-sharp-agents 不在执行层另建一套匹配规则。

如果其他扩展使用 `forceSystemPrompt` 或整段覆盖 `systemPrompt`，结构化 sections 可能无法进入最终请求。这属于扩展间覆盖问题，首版只保证 pi-sharp-agents 自身不采取这种覆盖方式，并通过真实子进程测试检查最终请求。

## 5. 核心概念

### 5.1 常见任务参考

常见任务示例用于帮助主模型理解子任务的工作性质，不设置固定分类、枚举值或任务编码。主模型可以根据实际任务参考这些示例，也可以处理示例之外的工作；不需要先把任务归入某一类，再按类别决定执行配置。任务类型不作为 `Agent` 工具参数，也不进入 subagent 的运行配置。

| 常见任务 | 说明 |
| --- | --- |
| 信息检索 | 在已知范围内查找文件、符号或内容 |
| 项目探索 | 了解项目结构、依赖和实现关系 |
| 方案规划 | 形成架构或实施计划，不修改文件 |
| 代码实现 | 编写或修改代码、配置和测试 |
| 代码审查 | 审查改动、设计、安全性和跨模块契约 |
| 文档与翻译 | 编写文档、维护知识材料或翻译文本 |
| 外部资料调研 | 调查外部资料和公开来源 |
| 日志读取、筛选与统计 | 从非格式化日志中读取、筛选和统计事实，属于探索性任务，优先使用 `explore`；subagent 不做原因分析，主模型根据事实完成解释 |
| 开发服务操作 | 启动、检查或停止开发服务 |

这些示例不是封闭列表，也不设置 `general` 等任务兜底编码。任务性质与执行角色是两个维度，主模型综合任务内容、风险和上下文，自主决定 `agent_type`、模型和推理强度。任务与某个专业类型匹配时，必须优先选择对应的 `coder`、`explore`、`reviewer` 或 `documentalist`，不能用 `generalist` 替代更合适的专业类型。只有当前已定义且启用的类型中没有更合适的选择时才使用 `generalist`。主模型不负责评估或建议新增专业类型，是否新增以及新增哪种 `agent_type` 完全由用户决定。

### 5.2 任务难度

难度描述任务本身，不是某个模型的标签。

| 难度 | 判断标准 | 示例 |
| --- | --- | --- |
| `L0` | 简单信息检索与获取、日志筛选与统计、文本翻译等，小模型即可完成，不太依赖思考能力 | 查询明确事实、读取并计数日志、按给定术语翻译短文本 |
| `L1` | 风险低、规则明确，或实现路径清晰的工程任务 | 格式化、常规 CRUD、明确范围内的跨文件修改、单线程故障、普通文档 |
| `L2` | 复杂度或风险较高，需要较强推理、综合分析或架构判断 | 技术选型、组件设计、算法优化、复杂调试、并发问题、代码审查 |
| `L3` | 极高难度或极高风险，普通分析和常规验证不足以控制风险 | 极端算法、核心并发、复杂系统性故障 |

评估时至少考虑风险、复杂度、上下文范围、可逆性和并行性。文件数量、是否涉及数据库以及业务重要性都不能单独决定难度。

只有任务本身就是 L3 时，首次定级才能直接使用 L3。失败后的升级遵循 `L0 -> L1 -> L2 -> L3`，不能仅因为一次报错就跨级。

### 5.3 模型与思考强度组合

`model_pool.toml` 含任何配置条目时，新建委派候选是 **Pi 运行时可用模型 ∩ scopedModels 允许的基础模型 ∩ 模型池配置中已配置的精确 model+thinking 组合**。即使当前主 Agent 的组合没有配置，也不启用主模型回退。合并后的模型池配置为空时，如果当前主 Agent 的模型与思考强度均存在，基础模型仍在运行时和 scope 内，且 Pi 支持该强度，这一精确组合是唯一新建候选；其他模型和其他强度一律拒绝。主模型运行时信息不足、不可用、超出 scope 或强度不支持时没有可委派候选。扩展不会把用户请求的模型或强度自动替换成另一个组合。

路由顺序为：分析请求、规划任务、评估任务类型与 `L0` 至 `L3` 难度、选择已启用 `agent_type`、获取委派候选，再按来源选择组合。存在配置条目时，按标志性能力优先和难度其次筛选，最后选择精确模型组合。空配置时只能选择 `source=main-agent-fallback` 的精确组合，该回退没有用户确认的难度或标志性能力，不参与这些筛选，模型池配置的派生 label 仍只标识组合。每个新建任务必须另行提供任务标题 `label`，高度概括任务内容并使用用户输入的语言；不得复制模型池配置 label，也不得用模型名、思考强度或 `agent_type` 代替标题。多个任务可共享同一模型组合，但同一 `subagent_arr` 内的任务标题必须唯一。Agent 列表和 scopedModels 来自注入目录或上下文，不在任务中调用交互式 `/scoped-agents` 或 `/scoped-models`。

普通路由规则只适用于已配置组合，优先同难度组合，没有完全同档时允许向更高难度组合兜底，不让较低难度组合自动承接较高难度任务。任务步骤存在标志性能力需求时，先筛选能覆盖该能力的组合；匹配组合不因自身难度更高而被排除，因此 `L2` 且含“图片识别”的 `k3.1-pro-high` 可承接 `L0`/`L1` 图片任务。安全边界是只允许高难度组合下沉，不允许低难度组合仅凭标记越级承接高档任务，也不能绕过 scope、运行时模态、`thinking_supported`、配置存在性或 agent 限制。没有能力匹配时回退普通难度筛选；多个候选再按任务适配度和难度接近程度选择。

`L0` 描述任务，不等于 `thinking=off`。Pi 的 `thinking_supported` 和运行时输入模态是技术能力上限；目录中的配置模态与运行时模态取交集。不同 provider 的派生 label 冲突、合并后逻辑组合重复或 label 重复都必须明确报错。

resume 沿用创建时的模型、强度和任务标题 `label`，不根据新 `prompt` 重命名；新指令可以是补充、修复或方向调整，标题无需与之完全对应。跨父会话 fork/clone 后的后续运行也保留原标题，`label` 与 `agent_id` 一起帮助用户识别原 subagent。修改或删除 `model_pool.toml` 不单独使旧任务失效；仍检查运行时可用性、scope、Pi 技术能力和 agent 启用状态，不改写旧快照。

## 6. TOML 配置设计

### 6.1 配置位置与合并

通用配置与模型池配置分别存储，两个文件都支持用户级和受信任项目级配置：

| 文件 | 范围 | 路径 | 规则 |
| --- | --- | --- | --- |
| `config.toml` | 用户级 | `getAgentDir()/sharp-agents/config.toml` | 保存执行参数和全局 Agent 启停设置；`/scoped-agents` 修改此文件 |
| `config.toml` | 项目级 | `<CONFIG_DIR_NAME>/sharp-agents/config.toml`（默认是 `.pi/sharp-agents/config.toml`） | 仅在项目受信任时读取；允许覆盖执行参数，不允许设置 `scoped_agents` |
| `model_pool.toml` | 用户级 | `getAgentDir()/sharp-agents/model_pool.toml` | 默认模型池配置来源，不作为模型启用名单 |
| `model_pool.toml` | 项目级 | `<CONFIG_DIR_NAME>/sharp-agents/model_pool.toml`（默认是 `.pi/sharp-agents/model_pool.toml`） | 仅在项目受信任时读取；同名模型条目覆盖用户级配置 |
| `model-candidates.toml` | 用户级 | `getAgentDir()/sharp-agents/model-candidates.toml` | 只由 `sharp-write-model-pool` 读取，用精确模型与前缀规则限制助手的候选展示和输入接受范围；不影响运行时目录、resolveModel 或 resume |

全局 Agent 启停只在用户级 `config.toml` 中设置。项目级配置出现 `scoped_agents` 时按配置错误处理，避免项目重新启用用户已经禁用的类型，也避免 `/scoped-agents` 的全局语义随工作目录改变。其他项目级配置不能绕过 scoped models，也不能扩大 agent 的工具权限。

配置解析必须整体成功后再替换旧快照；解析失败时保留旧快照用于诊断，但新的委派调用应返回明确的配置错误，不能把半份新配置投入运行。首版也可以先只实现用户级配置，再增加项目级覆盖，但配置加载模块应预留范围概念。

### 6.2 通用配置 `config.toml`

```toml
version = 1

[execution]
max_tasks_per_call = 8
max_concurrency = 4
task_timeout_sec = 900
agent_scope = "user"
confirm_project_agents = true

[scoped_agents]
# 默认省略 enabled，表示启用所有 agent_type。
# enabled = ["coder", "explore", "reviewer", "documentalist", "generalist"]
```

| 字段 | 类型 | 必填 | 默认值 | 约束与含义 |
| --- | --- | --- | --- | --- |
| `version` | integer | 否 | `1` | 通用配置保持 v1 契约，只接受 `1` |
| `execution.max_tasks_per_call` | integer | 否 | `8` | 单次调用允许提交的任务数，范围 `1..8` |
| `execution.max_concurrency` | integer | 否 | `4` | 当前扩展实例的全局运行并发，范围 `1..8` |
| `execution.task_timeout_sec` | integer | 否 | `900` | 单任务墙钟超时，范围 `1..86400` |
| `execution.agent_scope` | string | 否 | `"user"` | 可取 `"user"`、`"project"`、`"both"` |
| `execution.confirm_project_agents` | boolean | 否 | `true` | 运行需要确认的项目级 agent 前是否请求用户确认 |
| `scoped_agents.enabled` | string[] | 否 | 未设置 | 全局启用的 `agent_type` 名单；省略时启用所有已发现类型，空数组表示禁用所有类型，非空数组只启用列出的类型，只允许出现在用户级文件中 |

### 6.3 模型池配置 `model_pool.toml`

模型池配置以“模型 + 思考强度”组合为独立配置，不设置顶层 `version` 字段。表键和 label 都等于完整 model 去掉首个 `provider/` 前缀后的 modelId，拼接 `-` 和 thinking；不得从表键反向拆分模型或强度，因为 modelId 可含连字符、点和斜杠。

```toml
[models."k3.1-pro-low"]
model = "kimi-coding/k3.1-pro"
thinking = "low"
difficulty = "L1"
label = "k3.1-pro-low"
modalities = ["text", "image"]
signature_capabilities = []

[models."k3.1-pro-high"]
model = "kimi-coding/k3.1-pro"
thinking = "high"
difficulty = "L2"
label = "k3.1-pro-high"
modalities = ["text", "image"]
signature_capabilities = ["图片识别"]
```

| 字段 | 类型 | 必填 | 默认值 | 约束与含义 |
| --- | --- | --- | --- | --- |
| `model` | string | 是 | 无 | 完整 `provider/modelId`，保留大小写、斜杠、点和连字符 |
| `thinking` | string | 是 | 无 | 单值，Pi 支持的思考强度 |
| `difficulty` | string | 是 | 无 | 单值 `L0`/`L1`/`L2`/`L3` |
| `label` | string | 是 | 无 | 与表键和派生 label 完全一致，全文件唯一 |
| `signature_capabilities` | string[] | 否 | `[]` | 确有区分度的标志性能力，如“图片识别”；不是普通任务类型或通用 strengths 的替代品，能力匹配优先于难度 |
| `modalities` | string[] | 否 | `["text"]` | 配置模态；目录与 Pi 运行时输入模态取交集；写入 skill 自动使用该模型完整运行时模态 |

`billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels` 不是当前结构的有效字段，出现即明确报错，不静默忽略。规范化 `model + thinking` 必须唯一；受信任项目文件可按完整表键覆盖用户条目，但合并后必须再次检查逻辑组合与 label 唯一性。不同 provider 派生 label 冲突时明确报错，不静默改名或覆盖。无法读取、非法 TOML 或结构校验失败都会使整份配置原子失败，不暴露半份快照，由用户或开发者手动修正。

用户级 `model_pool.toml` 不存在，且合并后的受信任项目配置也没有有效候选时，扩展才显示初始化提示。提示说明空配置下主 Agent 精确组合回退的条件；回退有效或项目-only 配置已有合法候选时不显示。初始化提示和 live-context 路由注入都提供完整 Pi 运行时基础模型目录，逐项包含模型、输入模态和 `thinking_supported`，不受 scope 或模型池配置限制，并明确它不是委派候选。扩展不自动猜测语义、不生成看似生效的草稿。

`sharp-write-model-pool` 只按当前结构全量重建 `model_pool.toml`，在展示候选前读取用户级 `model-candidates.toml`。文件不存在表示无排除；`excluded_models` 使用完整 `provider/modelId` 精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith`。非法 TOML、字段类型错误或读取失败会阻止写入 `model_pool.toml`。助手从完整运行时目录应用排除规则，列出所有剩余候选并报告总数、可选数和排除并集数量；scopedModels 不过滤配置候选，只影响实际委派。排除文件由用户手动维护，skill 只写 `model_pool.toml`。现有 `model_pool.toml` 无效时必须先手动修正，不自动兼容旧结构。该 skill 展示候选与删除差异，确认后备份、原子写入、写后解析与逐字段语义比对，失败恢复备份，最后提示 `/reload`。配置错误时仍注入完整运行时目录供助手查看和用户修正，但不提供可执行委派候选。

### 6.4 内置 `agent_type` 与 agent 定义

首版内置以下五种类型。扩展包提供对应的默认提示词和工具配置，用户不需要先手工创建同名文件。

| `agent_type` | 职责 | 默认能力与使用规则 |
| --- | --- | --- |
| `coder` | 通用软件工程代理，负责功能开发、调试和修复 | 可读写文件并执行命令；任务与软件工程匹配时优先使用 |
| `explore` | 只读探索代理，负责查找文件、梳理调用关系、回答代码库问题，以及读取、筛选和统计日志事实 | 只读；默认只暴露 `read`、`grep`、`find`、`ls`，不写文件或执行命令；日志读取、筛选与统计优先使用此类型，不做根因推测 |
| `reviewer` | 代码评审代理，检查改动是否偏离目标、存在遗漏或设计缺陷，并评估对相关功能、契约和回归风险的影响 | 只读；默认只暴露 `read`、`grep`、`find`、`ls`，不写文件或执行命令；作为独立于 `coder` 的交叉审核，通常使用不同或更强的模型 |
| `documentalist` | 文档与知识材料代理，负责技术文档、手册、架构说明等的撰写、重构和审校 | 可读取和修改文档；默认不提供命令执行工具，文档任务优先于 `coder` 和 `generalist` |
| `generalist` | 通用任务代理 | 仅在没有更合适的专业代理时使用；默认采用子进程通用工具集，不作为专业类型的静默回退 |

内置类型也受 `/scoped-agents` 的全局启用范围约束。内置定义是同名覆盖顺序中的最低层级，用户级定义可以覆盖内置定义，受信任项目级定义再按现有规则覆盖用户级定义；项目级覆盖仍须通过项目信任、确认和工具权限检查。

自定义 agent 文件沿用官方示例的 Markdown 格式，但模型和推理由调用参数决定：

```markdown
---
name: explore
description: 只读探索项目结构并返回压缩后的调查结果
tools: read, grep, find, ls
---

你是项目探索 agent。只读调查指定范围，返回相关文件、关键符号、调用关系和未解决问题。
```

agent 的 `name`、`description` 和正文是必填内容，`tools` 可选。省略 `tools` 表示使用子进程的默认工具，因此 `generalist` 和其他需要广泛能力的自定义 agent 应谨慎使用这一写法。

`model`、`thinking` 和 `thinkingLevel` 不属于本扩展的 agent schema。加载器不读取这些字段；诊断命令应提示它们不会生效。这样可以避免出现“文件看似指定了模型，实际却被调用参数覆盖”的隐性行为。

新建 agent 时，扩展保存名称、正文和工具列表的不可变快照。之后修改同名 Markdown 文件只影响新建 agent，不影响已有 agent 的 resume。需要新版提示词或工具时，主模型必须新建 agent。

同名 agent 的覆盖顺序为内置定义、用户级定义、受信任项目级定义，后者覆盖前者。启用 `both` 时才允许项目级定义参与覆盖。项目级 agent 是仓库控制的提示词，必须沿用项目信任和确认机制。

### 6.5 全局 Agent 启停与 `/scoped-agents`

`scoped_agents.enabled` 是按 `agent_type` 记录的启用名单。这里的 `enabled` 属于 `config.toml`，不是在 Agent Markdown frontmatter 中增加同名字段。名单默认值和元素约束如下：

- 文件或 `enabled` 字段不存在时，启用所有已发现的 Agent 类型，包括以后新发现的类型。
- `enabled = []` 表示禁用所有类型；数组非空时，只启用列出的类型。使用显式启用名单后，新发现的类型不会自动启用，需要由用户加入名单。
- 元素必须是非空字符串，解析时去除首尾空白并去重；启用判断使用精确的 `agent_type` 匹配。
- 暂时未发现的名称可以保留在名单中，以免切换项目或暂时移除 Agent 文件后丢失用户的全局选择；`/agents` 诊断可以将这些条目标为“当前未发现”。
- `/scoped-agents` 展示所有当前发现的类型，并根据启用名单显示勾选状态，使用户能够启用或禁用它们。字段省略时，界面将所有当前发现的类型视为已启用；空数组则全部显示为未启用。

`/scoped-agents` 通过 `pi.registerCommand()` 注册，并在交互模式中使用 `ctx.ui.custom()` 提供多选界面。命令读取用户级 `config.toml` 中保存的目标状态，以原子写入方式更新 `scoped_agents.enabled`，不得覆盖 `execution` 等其他配置项。用户选择“全部启用”时删除 `enabled` 字段，选择“全部禁用”时写入空数组，选择部分类型时写入非空名单。保存部分类型时，暂时未发现的启用条目也要保留。写入失败时不报告成功，也不修改当前内存快照。

**保存与生效是两个阶段。** 命令保存成功后只修改磁盘文件，不刷新当前会话的配置快照、Agent registry 或已注入的路由目录，并提示用户执行 `/reload`。新启动的会话直接读取新配置；已开启会话只有在 `/reload` 成功后才使用新名单。`/reload` 前重新打开 `/scoped-agents` 时，界面显示磁盘中的目标状态，并可标明它与当前生效快照不同。

新的启用名单生效后：

1. 主模型看到的路由目录只包含已启用的 `agent_type`，但 `/scoped-agents` 和 `/agents` 仍能展示禁用状态。
2. 新建任务使用已禁用类型时返回 `agent_disabled`，不得启动子进程。
3. resume 时检查原记录中的 `agent_type`；即使旧快照、子会话和模型仍然有效，只要该类型已被禁用，就返回 `agent_disabled`，不得利用旧快照绕过当前限制。
4. 禁用只改变后续执行的准入，不向执行管理器发送取消信号。已经运行的任务继续执行，用户需要停止时仍通过现有取消机制显式取消。
5. 重新启用并完成 `/reload` 后，该类型恢复新建和 resume 资格；resume 仍沿用原来的不可变执行快照。

## 7. 主模型提示词设计

### 7.1 注入方式

扩展通过 `before_agent_start` 的 `systemPromptOptions.sections` 注入独立段落，而不是修改用户输入。每次父代理开始新一轮运行时都重新生成模型目录，以反映 `/reload`、认证变化和 scoped models 的变化。

子进程通过环境标记识别自身是 subagent。扩展在子进程中不再注册委派工具，也不注入路由段落，以避免递归委派和提示词膨胀。

### 7.2 提示词内容

路由提示词放在扩展包内的 `resources/routing.md`，由入口模块读取。提示词应包含以下规则：

1. 主模型负责需求理解、任务拆分、依赖判断、边界定义和最终汇总。
2. 只委派边界清晰、可独立执行、可验证的任务。
3. 每个任务说明必须自包含，包括背景、目标、路径、约束和验收要求。
4. 并行任务不得修改相同文件、共享可变状态或依赖彼此结果。
5. 信息不足以定级时，先委派只读探索，再根据结果拆分和定级。
6. 每次委派都必须显式选择当前已启用的 `agent_type`，不得省略或默认回退到 `generalist`。参考第 5 节的常见任务示例和难度说明，自主判断模型和推理强度；任务匹配专业类型时优先使用 `coder`、`explore`、`reviewer` 或 `documentalist`。只读日志分析属于探索任务，选择 `explore`，不使用 `generalist`。只有当前没有更合适的专业类型时才使用 `generalist`，主模型不评估或建议新增专业类型，新增与否由用户决定。任务性质、难度和选择原因不作为工具参数传递。
7. 只使用当前注入目录中的精确模型 ID，不猜测模型名称。
8. 模型池配置非空时，从运行时可用、scope 和配置均允许的精确组合中，先匹配标志性能力，再优先同难度；无同档时向更高难度兜底，不让低难度组合越级承接高难度任务。模型池配置为空时，只允许符合条件的主 Agent 精确组合回退，不应用难度或标志性能力筛选。
9. 推理强度应与任务相匹配，不能把所有任务都设为最高档。已配置组合只能使用其配置的 thinking，且必须属于 Pi `thinking_supported`；空配置回退只能使用主 Agent 当前强度，不能选择其他强度或扩大模态能力。
10. 主模型拿到 `explore` 的结果后，直接基于这些事实进行汇总、必要解释和回答，不自动重复读取相同文件或日志，也不再以复核为名发起相同探索。只有结果存在明确缺漏、相互矛盾或用户提出新问题时，才通过 resume 追加具体的探索目标，避免重复消耗 token。
11. 日志探索子任务只做非格式化内容的读取、筛选和统计，不做根因分析、主观评价或修复建议。subagent 返回实际看到的内容和统计结果，不把事实改写为原因或结论；必要的归因和解释由主模型完成。
12. 日志结果要忠实保留关键原文措辞、时间戳、数量、明确字段和所有不同的相关事实，同时使用紧凑列表或表格减少文本。相同或仅有明确字段差异的重复消息可以聚合，但要保留出现次数、首尾时间和少量代表原文；无法归并的不同事实逐项保留，不得为了简短而省略异常项。不要倾倒大段原始日志，并注明读取范围、筛选条件、无法读取或截断的部分。这里的“原汁原味”指不加入 subagent 自己的分析，而不是返回大量文本。
13. 日志探索只提供事实采集结果，不自动创建 `coder` 或进入修复流程。只有用户明确要求实施修复时才允许新增修复任务；用户目标包含“暂时不修改代码”等限制时，严禁修改代码或委派修改任务。
14. `coder` 负责完成指定问题点的实现和自身验证。需要独立代码评审时，后续新建 `reviewer`，把原始目标、改动范围和已有验证结果传给它；`reviewer` 不只重复检查问题点是否改对，还要审查相关功能影响、跨模块契约和回归风险。
15. 独立 `reviewer` 通常使用与 `coder` 不同或更强的模型进行交叉审核，具体选择仍由主模型依据任务和模型池配置决定，不自动升级，也不把主模型自己的重复阅读当作替代品。
16. 不自动改派或升级。收到失败后，先判断失败来自模型、上下文、工具、任务拆分、环境还是权限。
17. 同一 agent 的配置仍然足够、只需根据新反馈继续修复时，优先使用 resume，保留原子会话。
18. 需要更换模型、agent、工具或升级难度时，通过新调用传递旧任务的 handoff 和必要上下文，并沿难度链逐级升级。
19. 与已有 subagent 的后续交互只能通过 `Agent` 的 resume 模式追加任务，不使用 steer、mentions 或直接对话入口，也不调用 `SubagentWorkflow`。

### 7.3 模型目录格式

每次注入的委派目录按来源逐行展示。已配置组合格式如下：

```text
model=kimi-coding/k3.1-pro | thinking=high | source=configured | difficulty=L2 | label=k3.1-pro-high | context=... | thinking_supported=... | modalities=text,image | signature_capabilities=图片识别
```

空配置的主 Agent 回退使用 `source=main-agent-fallback`，展示模型、精确强度、派生 label、上下文窗口、运行时输入模态与 `thinking_supported`，不展示虚构的 `difficulty` 或 `signature_capabilities`。live-context 注入还包含独立完整 Pi 运行时基础模型目录，供 `sharp-write-model-pool` 使用；该目录包含 scope 外和未配置模型，但不是委派候选。

诊断另外按基础运行时模型报告缺少配置的模型，并报告不可用、超 scope 或强度不受支持的孤立配置，不把强度后缀误认为新模型。

委派目录只列出本次运行实际可选的组合。目录中还应明确说明：未列出的组合不能由主模型自行假定可用；如果需要使用未列出组合，调用后会收到失败结果。

## 8. 工具接口

### 8.1 工具名称

本扩展的目标是替换 pi-subagents，因此工具直接使用 `Agent`，不需要为两个扩展同时运行而设计兼容层。这样可以保持主模型已有的委派提示词和调用习惯。

### 8.2 新建与恢复模式

`Agent` 提供两种互斥模式：

- **新建模式**使用 `subagent_arr`。数组长度为 1 时表示单个委派，长度大于 1 时表示并行委派。
- **恢复模式**使用 `resume` 和 `prompt`，每次恢复一个已经结束的 agent。首版不提供并行批量 resume。

一次调用必须且只能选择其中一种模式。

新建模式：

```json
{
  "subagent_arr": [
    {
      "label": "梳理认证模块",
      "agent_type": "explore",
      "prompt": "只读调查认证模块。说明相关文件、入口函数、调用关系和测试位置，不要修改文件。",
      "model": "provider-a/small-model",
      "thinking": "low"
    }
  ]
}
```

恢复模式：

```json
{
  "resume": "agent-01JYC8M4E8N2K3Q6N0W4E4P0Z7",
  "prompt": "根据主模型最新收到的类型错误继续修复。保留上一轮修改，运行受影响的类型检查，并返回本轮新增改动和验证结果。"
}
```

| 字段 | 类型 | 必填 | 默认值 | 约束与含义 |
| --- | --- | --- | --- | --- |
| `subagent_arr` | object[] | 新建时必填 | 无 | 首版包含 `1..8` 项；实际上限取配置与 schema 上限中的较小值 |
| `resume` | string | 恢复时必填 | 无 | 当前父会话可见的 agent ID，必须精确匹配 |
| `prompt` | string | 恢复时必填 | 无 | 本轮追加的任务说明，去除首尾空白后不能为空 |
| `subagent_arr[].label` | string | 是 | 无 | 本次任务的短标题，高度概括任务内容并使用用户输入的语言；调用内唯一；不得复制模型池配置 label，也不得用模型名、思考强度或 `agent_type` 代替；持久化用于结果识别；agent ID 由扩展另行生成 |
| `subagent_arr[].agent_type` | string | 是 | 无 | 强制指定使用哪个 agent 执行，没有默认值；可取内置或已发现的自定义类型，例如 `coder`、`explore`、`reviewer`、`documentalist`、`generalist` |
| `subagent_arr[].prompt` | string | 是 | 无 | 主 Agent 交给 subagent 的自包含任务说明，去除首尾空白后不能为空 |
| `subagent_arr[].model` | string | 是 | 无 | 精确的 `provider/modelId`；没有裸模型名或模糊匹配 |
| `subagent_arr[].thinking` | enum | 是 | 无 | 单值；必须属于 `thinking_supported`。模型池配置非空时精确组合必须已配置；空配置时必须等于符合条件的主 Agent 当前强度 |

任务类型、任务难度和路由原因只用于主模型选择执行配置，不属于工具参数，也不进入 subagent 的运行配置。

每次新建都返回稳定的 `agent_id`。同一 agent 后续 resume 继续使用这个 ID，并增加运行轮次编号，方便区分每次返回的输出和用量。

恢复模式不接受新的 `agent_type`、`model`、`thinking` 或任务标题 `label`。resume 会复用创建时的配置快照、任务标题和子会话历史，但仍须通过当前全局 Agent 启用范围检查。resume 始终保留创建时的任务标题，不根据新 `prompt` 重命名；新指令可以是补充、修复或方向调整，标题无需与之完全对应。跨父会话 fork/clone 后的后续运行也保留原标题，`label` 与 `agent_id` 一起帮助用户识别原 subagent。需要改变执行配置时，主模型必须新建 agent，并传递必要的 handoff。

resume 是主模型继续原任务的结构化执行模式，不是通用聊天 API。只有主模型可以发起 resume，扩展不向用户或其他工具提供直接向该 subagent 发送消息的入口，也不支持在运行中 steer。

首版不提供 `agentScope`、`confirmProjectAgents`、模型回退或自动升级等工具参数。这些行为由受信任配置控制，不能由主模型在一次调用中临时扩大权限。

### 8.3 校验边界

新建模式依次校验：

1. 参数数量、枚举值、每个新建任务的非空任务标题及调用内标题唯一性、任务文本，以及每个新建任务是否显式提供非空 `agent_type`；
2. agent 是否存在，项目级 agent 是否获准运行；
3. `agent_type` 是否在当前生效的全局启用范围内；
4. 模型是否在 Pi 当前可用列表中，并且位于 scoped models 内；
5. 模型池配置非空时，精确 model+thinking 必须已配置，且请求强度被 Pi 运行时模型接受；模型池配置为空时，请求必须等于当前主 Agent 的精确模型和强度，且通过同样的运行时、scope 与强度检查。

恢复模式依次校验：

1. agent ID 是否存在，并且属于当前父会话或其祖先分支；
2. agent 是否已经结束，且没有另一轮 resume 正在运行；
3. 持久会话和创建时的配置快照是否完整；
4. 原记录中的 `agent_type` 是否在当前生效的全局启用范围内；
5. 原模型是否仍在 Pi 当前可用列表中并位于 scoped models 内；
6. 工作目录是否仍然有效，项目信任和权限是否仍然满足要求。

resume 不重新选择 agent 或模型，也不把当前同名 agent 文件静默应用到旧会话。配置快照缺失时应返回 `resume_unavailable`，不能退化成没有历史的新任务。

模态和任务适配主要依赖主模型判断。首版没有描述任务所需模态的结构化字段，因此执行器不能可靠推断这项要求，也不能声称能够判断模型是否“足够聪明”。如果后续增加附件参数，扩展才应对能够确定的模态不匹配执行硬性拒绝。

## 9. 执行架构

### 9.1 模块职责

```text
src/index.ts                 扩展组合根，注册工具、事件、诊断和配置命令
src/config.ts                TOML 发现、解析、校验和配置快照
src/scoped-agents.ts         `/scoped-agents` 多选界面和用户级配置写入
src/agents.ts                agent 发现、覆盖规则和项目信任处理
src/catalog.ts               合并 Pi 可用模型、scoped models 和模型池配置
src/routing-context.ts       生成并注入任务路由提示词与模型目录
src/tool.ts                  工具 schema、参数校验和结果协议
src/execution-manager.ts     会话级队列、全局并发、取消、超时和 agent 互斥锁
src/process-executor.ts      Pi 子进程、JSONL 解析和进程终止
src/session-store.ts         子会话创建、恢复、父分支复制和持久文件定位
src/run-record.ts            配置快照、agent ID、状态、输出、错误和用量结构
src/record-store.ts          父会话记录持久化、分支重建和所有权检查
src/renderer.ts              折叠与展开的 TUI 渲染
resources/agents/*.md        五种内置 agent 的默认提示词与工具配置
resources/routing.md         主模型路由提示词
```

路由、策略和执行必须分开。`routing-context.ts` 可以帮助主模型形成决策，但 `execution-manager.ts` 只执行已经校验的请求，不再根据难度猜测另一个模型。

### 9.2 为什么选择持久子进程后端

首版继续使用官方示例已经验证的独立子进程后端，但将一次性会话改为扩展私有的持久会话。Pi CLI 已提供 `--session-id` 和 `--session-dir`：同一个 ID 不存在时创建会话，存在时打开当前工作目录中的已有会话，因此不需要为了 resume 同时引入第二套 SDK 执行后端。

主要优点是上下文隔离明确，单个子进程崩溃不容易破坏父会话，每轮 resume 仍然可以复用同一套 JSON 事件处理。主要代价是每次运行都有进程启动开销，跨进程记录、所有权和文件清理需要由扩展明确维护。

`ProcessExecutor` 和 `SessionStore` 应保持独立接口。如果后续需要大量常驻子会话或更细粒度的资源控制，可以再评估基于 `createAgentSession()` 的进程内后端，而不是在首版同时维护两套实现。后端抽象不得演变成直接对话或 `SubagentWorkflow` 的隐式入口。

### 9.3 子进程调用与子会话存储

新建 agent 时使用等效于以下参数的独立进程：

```text
pi --mode json -p
   --session-dir <当前父会话私有的 agent 会话目录>
   --session-id <新建的 agent ID>
   --model <provider/modelId>
   --thinking <level>
   --tools <agent 的工具列表>
   --append-system-prompt <持久化的 agent 配置快照>
   <prompt 内容>
```

resume 使用相同的会话目录、agent ID、任务标题 label、模型、推理强度、工具和提示词快照，只把最后的 prompt 换成本轮追加内容。label 始终保留创建值，不随新指令改名；跨父会话 fork/clone 后继续沿用：

```text
pi --mode json -p
   --session-dir <原父会话对应的 agent 会话目录>
   --session-id <原 agent ID>
   --model <创建时记录的 provider/modelId>
   --thinking <创建时记录的 level>
   --tools <创建时记录的工具列表>
   --append-system-prompt <创建时保存的 agent 配置快照>
   <本轮 prompt 内容>
```

显式传入原模型和原推理强度是为了让恢复语义可检查，而不是允许主模型在 resume 时重新指定。启动后仍要核对子进程报告的实际模型；如果不一致，应返回失败，不能继续把结果标记为原配置下的运行。

扩展在 `getAgentDir()` 下设置私有存储根目录，并按父会话 ID 划分子目录。每个子目录包含 Pi 子会话、不可变的 agent 提示词快照和运行元数据。私有目录中的会话不出现在用户普通的 `/resume` 列表中。agent ID 必须满足 Pi 的会话 ID 字符约束，新建时还要检查 ID 冲突，避免意外打开旧会话。

具体实现应复用当前 Pi 可执行入口定位方式，不假定所有安装方式都能直接从 PATH 找到 `pi`。创建时的提示词快照不能在单轮运行结束后删除，否则 resume 无法保证使用同一 agent 配置。

环境变量中增加仅供本扩展识别的子进程标记。标记用于阻止本扩展在子进程中重新注册工具，不改变其他扩展的安全策略。启动时保留父进程实际使用的 agent 目录和正常扩展发现机制，不通过 `--no-extensions` 或不必要的 `--agent-dir` 覆盖切断 pi-model-calibrate；具体兼容约束见第 4.5 节。

### 9.4 父会话分支与所有权

每条 agent 记录都保存 `ownerParentSessionId`、子会话目录、子会话文件和 agent ID。当前父会话尝试 resume 时：

1. 如果所有权一致，直接打开原子会话并追加本轮对话。
2. 如果记录来自父会话的祖先分支，先用 Pi 的 fork 能力复制子会话，再为当前父会话生成新的 agent ID 和记录。原分支的原子会话保持不变。
3. 如果记录不属于当前父会话的祖先，拒绝恢复，避免跨项目或跨无关会话取得上下文。
4. 同一个 agent 同时只允许一个运行或 resume。不同 agent 之间仍受全局并发池限制。

这样可以让父会话 `/fork` 或 `/clone` 后的两个分支独立继续同一个历史 agent，而不会把两段新对话交错写入同一个 JSONL 文件。

### 9.5 事件处理

执行器持续读取标准输出，按 LF 切分 JSONL，不能让管道缓冲区写满后阻塞子进程。处理规则包括：

- `message_update` 只用于流式显示，最终内容以 `message_end` 为准；
- `tool_execution_start`、`tool_execution_update` 和 `tool_execution_end` 用于显示当前活动；
- `turn_start` 和 `turn_end` 用于更新进度；
- `agent_settled` 表示子进程没有剩余自动工作；
- 非零退出码、终止信号、模型消息的 `stopReason = "error"` 和 `stopReason = "aborted"` 必须分别处理；
- 即使进程退出码为 0，也不能忽略消息流中的模型错误；
- 无法解析的单行写入诊断日志，但不能把它当作 assistant 文本返回。

### 9.6 并发和取消

`ExecutionManager` 是会话级单例。它管理所有 `Agent` 调用提交的新建和恢复任务，因此多个工具调用同时发生时也不会突破全局并发上限。每个 agent 另有独立互斥锁，同一个 agent 的第二轮运行必须等第一轮彻底退出后才能开始。

并行调用等待全部任务进入终态，不因第一个任务失败而取消其他任务。父调用的 `AbortSignal` 触发时：

1. 将本次调用中尚未启动的任务标为已取消；
2. 终止本次调用已经启动的子进程；
3. 等待进程实际退出并保留部分结果；
4. 将其他仍在运行的任务留给其所属调用管理，不全局误杀。

超时使用 `task_timeout_sec`，超时是失败原因，不是成功状态。首版不自动重试超时任务。

## 10. 结果协议与失败处理

### 10.1 运行记录

每个 agent 都有持久记录，每次新建或 resume 再产生一条独立的运行记录。逻辑结构如下：

```typescript
interface AgentRecord {
  id: string;
  ownerParentSessionId: string;
  label: string;
  agentType: string;
  requestedModel: string;
  requestedThinking: string;
  cwd: string;
  snapshotPath: string;
  sessionDir: string;
  sessionFile?: string;
  runCount: number;
}

interface AgentRun {
  agentId: string;
  runIndex: number;
  kind: "create" | "resume";
  label: string;
  status: "queued" | "running" | "completed" | "failed" | "aborted";
  effectiveModel?: string;
  effectiveThinking?: string;
  output: string;
  error?: {
    kind: string;
    message: string;
    stderr?: string;
    stopReason?: string;
  };
  usage?: unknown;
  metrics: {
    executionMs: number;
    generationMs: number;
    outputTokens: number;
    tokensPerSecond?: number;
    cachePercent?: number;
    contextTokens?: number;
    contextWindow?: number;
    contextPercent?: number;
  };
  startedAt?: string;
  finishedAt?: string;
}
```

这里只表示逻辑结构，不要求首版原样使用这些 TypeScript 声明。创建时的 agent 正文、工具、模型和推理强度都进入不可变快照。resume 只增加 `runCount` 和新的 `AgentRun`，不改写原配置。pi-model-calibrate 的校准内容是独立于这份快照的动态 system prompt 层，每轮由子进程重新读取，详见第 4.5 节。

若子进程没有报告实际推理强度，`effectiveThinking` 必须留空，不能把请求值当成已经确认的实际值。每轮输出只包含该轮子进程产生的新消息，不能因为打开了持久会话就把历史答案再次放入本轮结果。

`metrics` 是对话中 `Agent` 工具行的渲染数据源。它随流式事件更新，并随最终工具结果保存，使折叠视图在运行结束后仍能显示执行时间、输出速度和上下文占用。指标缺失时保留空值，不用零代替“尚未获得数据”。

扩展通过 `pi.appendEntry()` 把可恢复的 agent 索引写入父会话，并在 `session_start`、`session_tree` 和父会话 fork 后从当前分支重建索引。详细对话由 Pi 子会话文件保存，不把整段子会话复制进父会话上下文。

### 10.2 失败类别

| 失败类别 | 触发时机 | 主模型可采取的动作 |
| --- | --- | --- |
| `invalid_request` | 参数或 label 不合法 | 修正工具参数 |
| `configuration_error` | TOML 无法解析或配置不兼容 | 报告配置问题，必要时请求用户处理 |
| `unknown_agent` | agent 不存在或不可用 | 选择已发现且启用的 agent，或报告定义问题；不得静默回退到 `generalist` |
| `agent_disabled` | 新建或 resume 使用的 `agent_type` 不在当前全局启用范围内 | 通过 `/scoped-agents` 启用并 `/reload`，或选择已启用类型新建；resume 不更换原类型 |
| `project_agent_denied` | 用户拒绝项目级 agent | 不绕过拒绝，改用用户级 agent 或停止 |
| `unknown_resume` | agent ID 不存在或不属于当前父会话分支 | 使用结果中返回的有效 agent ID，不猜测其他会话的 ID |
| `resume_busy` | 同一个 agent 仍在运行或已有 resume 在执行 | 等待当前轮次结束，不并发写入同一子会话 |
| `resume_unavailable` | 子会话或配置快照缺失、损坏 | 报告需要新建 agent，并保留已确认的错误 |
| `model_unavailable` | 模型不在 Pi 当前可用列表、超出 scoped models，或运行时不可用 | 新建时选择当前可用模型；resume 时恢复原可用范围，或改为新建 agent，不自动替代模型 |
| `unsupported_thinking` | 推理强度不被配置或模型支持 | 保留模型并调整推理强度，或重新选择模型 |
| `spawn_failed` | 无法启动 Pi 子进程 | 报告本地运行环境问题 |
| `provider_error` | 认证、限流、连接或 provider 返回错误 | 区分环境失败和能力不足，不盲目升级 |
| `model_mismatch` | 子进程实际模型与创建时记录不一致 | 停止把结果归为原模型，检查模型解析与配置 |
| `timeout` | 超过单任务时间上限 | 缩小任务、补充上下文或调整后续尝试 |
| `output_limit` | 模型因输出长度限制而结束 | 缩小输出范围或分段执行 |
| `aborted` | 用户或父调用取消 | 尊重取消，不自动重启 |
| `unknown_failure` | 其他无法归类错误 | 返回原始诊断，由主模型决定 |

模型不可用、认证失败和超时并不证明模型能力不足。主模型可以换同档可用模型，但不能把这些错误直接当成升级难度的证据。

如果进程正常运行并返回文本，扩展只报告执行完成。主模型根据结果类型采用不同的后续方式：`explore` 提供的事实直接用于汇总、必要解释和回答，不自动进行第二轮相同探索或复核；日志探索只返回筛选和统计事实，主模型不重复读取日志来完成归因。代码改动需要独立审核时，由新建的 `reviewer` 检查相关影响和回归风险。模型能力是否不足仍由实际错误和任务表现判断，不靠重复执行同一任务制造额外开销。

### 10.3 返工与升级流程

`explore` 结果不自动进入返工或复核流程。主模型直接将其用于回答；只有结果存在明确缺漏、相互矛盾或用户追加问题时，才针对新增目标 resume。日志分析结果本身不触发 `reviewer`、`coder` 或任何修复操作。

其他任务收到结果后，主模型先读取指定轮次的状态、错误、部分输出和 handoff，再区分继续返工和重新路由：

1. **配置足够但结果需要修正。** 使用原 `agent_id` 调用 resume，提供具体反馈、完整报错和验收要求。子会话保留上一轮已经完成的探索和修改，主模型不需要重复粘贴全部历史。
2. **同一验证闭环出现新失败。** 继续 resume 原 agent，只追加本轮新错误。扩展只返回本轮新增的文本、诊断和用量。
3. **需要更换 agent 或工具。** 新建 agent，并在任务说明中携带旧 agent 的 handoff 和必要上下文。resume 不允许改变这些配置。
4. **原模型暂时不可用。** 主模型可以等待 Pi 模型恢复或调整 `/scoped-models`，也可以新建一个符合当前难度的可用模型并传递 handoff。这类错误本身不构成难度升级证据。
5. **有证据表明模型能力不足。** 按 `L0 -> L1 -> L2 -> L3` 提升一级，新建 agent 并重新选择模型。升级不会通过 resume 修改旧会话的模型。

多次失败、多个 subagent 结论冲突或 subagent 明确请求更强模型，都可以作为主模型考虑升级的依据，但不会触发扩展自动升级。resume 会沿用创建时的 agent 系统提示词快照，但不会把上一轮任务说明再次作为新用户消息发送，也不会把旧结果当作新答案。

## 11. 输出、用量和界面

### 11.1 返回给主模型的内容

每个任务都单独返回 `agent_id`、`run_index`、标题、状态、`agent_type`、请求模型和推理强度，以及本轮最终输出或失败证据。resume 返回相同的 `agent_id`、原任务标题和递增的 `run_index`，便于主模型继续跟踪同一个子会话；新 prompt 只更新本轮内容，不改写标题。

- 每个任务返回给主模型的文本沿用 Pi 的 50 KB 和 2000 行上限。
- 并行任务分别应用上限，不能把未截断的所有输出拼成一个超大工具结果。
- 失败时优先保留错误、终止信号、标准错误、最后助手输出和部分 handoff。
- 每轮完整事件流写入该 agent 私有目录中的诊断文件，模型可见文本说明是否发生截断以及诊断文件位置。
- 子会话、配置快照和运行记录需要跨 reload 和父会话恢复继续保留，不能在 `session_shutdown` 时删除。
- 过期记录的清理应由显式用户命令或明确的保留策略执行，不能由模型工具暗中删除。后续若增加自动清理，必须保证不会删除仍被任何父会话分支引用的子会话。

### 11.2 用量

工具结果返回本次调用中所有运行轮次合计的 `usage`，让 Pi 的 footer、`/session` 和 RPC 会话统计能够计入嵌套模型调用。`details` 同时保留每个 agent、每个 run 的模型、token、费用、turn 数和处理后的上下文用量。resume 只统计本轮新增用量，不能重新累计子会话历史中的用量。

不要同时对同一批调用使用工具结果 `usage` 和 `pi.appendUsage()`，否则会重复计数。不同模型的上下文窗口不可直接相加，因此界面应逐项显示上下文用量，只聚合可累加的 token、费用和 turn 数。

### 11.3 对话中的 Agent 工具行

运行状态和核心指标只显示在对应的 `Agent` 工具行内，不创建底部运行时 subagent 面板。单行摘要保留任务标题、模型与思考强度以及执行时间，并增加 subagent 类型、`tok/s`、缓存比例与上下文占用：

```text
├─ Agent ✓  coder · 梳理认证模块 · qwen3-coder (low) · 28 tok/s · 97% · 36.8k/1M (4%) · 12s
└─ Agent ⠋  reviewer · 检查并发风险 · k3.1-pro (high) · 31 tok/s · 94% · 24.6k/200k (12%) · 27s
```

各字段的含义如下：

| 字段 | 展示规则 |
| --- | --- |
| 状态 | 排队、运行、成功、失败和取消分别使用明确的图标或文字；失败不会显示成功勾号 |
| subagent 类型 | 使用实际调用的 `agent_type` 值，例如 `coder`、`reviewer`、`explore` |
| 任务标题 | 始终显示调用中的 `label`；新建时使用用户语言概括本次任务，不显示模型池配置 label |
| 模型与思考强度 | 使用 `模型id (思考强度)`，例如 `step-5 (high)`；只去掉模型标识开头的 provider 前缀，模型 ID 自身包含的 `/` 保持不变 |
| 执行时间 | 按整数秒显示，去掉毫秒部分，例如 `90.5s` 显示为 `1m30s`；不足一分钟显示 `Ns`，满一分钟显示 `NmNs`；运行中持续更新，进入终态后固定 |
| `tok/s` | 显示当前这一轮 agent 的平均模型输出速度；数据不足时只显示占位符 `—`，不附加 `tok/s` 单位 |
| 缓存比例 | 显示最近一次有效模型请求的缓存读取占比，例如 `97%`；位于 `tok/s` 和上下文占用之间，无法计算时显示 `—` |
| 上下文占用 | 显示 `<已用 tokens>/<模型窗口> (<百分比>)`；已使用数量或模型窗口无效时，对应位置显示 `?`，两者都无效时显示 `?/? (?%)` |

并行调用为每个 subagent 保留独立工具摘要行，分别显示类型、执行时间、速度、缓存比例和上下文。折叠列表使用 `├─` 和 `└─` 连接同一调用中的任务，每个 subagent 始终只占一行。不能把多个模型的输出速度或缓存比例平均成一个值，也不能把不同子会话的上下文占用相加。

摘要中的所有字段从左往右排列，字段之间统一使用 ` · ` 分隔，不再把统计指标右对齐。内容的可见宽度超过终端行宽时，保留左侧内容并从右侧截断，末尾使用 `...` 表示省略；摘要不换行，也不为了保留右侧指标而把其他内容挤到下一行：

```text
├─ Agent ✓  coder · 梳理认证模块 · qwen3-coder (low) · 28 tok/s · 97% · 36.8k/1M...
```

### 11.4 指标计算口径

**执行时间与输出速度使用不同的计时范围。** 执行时间表示该轮 agent 从开始运行到进入终态的墙钟时间，包含模型请求、工具执行和子进程内部等待，但不包含在扩展并发队列中的等待时间。尚未启动的任务不显示伪造的运行时长。

`tok/s` 按以下公式计算，包含每次请求从发出到收到首个输出的等待时间（TTFT），因此表示整次响应的平均输出吞吐量，而不是只覆盖解码阶段的速度：

```text
tok/s = 本轮所有 assistant 消息的 output tokens 之和 / 本轮累计模型生成秒数
```

- 在 assistant `message_start` 与对应 `message_end` 之间累计模型生成时间，多轮生成时间相加。
- 工具执行、子进程启动、并发排队和用户取消后的等待都不计入模型生成时间，避免把长测试或命令执行误算成模型生成缓慢。
- 输出 token 以权威 `message_end.message.usage.output` 为准；流式 `message_update.usage` 只有在 provider 提供有效累计值时才用于实时更新。
- resume 只累计本轮的新 output tokens 和新生成时间，但上下文占用反映恢复后的完整子会话。
- 没有有效 usage 或生成时长为零时只显示 `—`，不附加 `tok/s` 单位，也不通过字符数伪造精确速度。

**缓存比例表示最近一次有效模型请求的缓存读取占比。** 它显示在 `tok/s` 后面、上下文占用前面，采用与 Pi footer 一致的计算口径：

```text
promptTokens = input + cacheRead + cacheWrite
cachePercent = cacheRead / promptTokens × 100
```

- 每次有效 assistant `message_end` 都用本次请求的值替换旧值，不对多轮百分比求平均，也不把各轮 cacheRead 和 promptTokens 分别累加后计算。
- `promptTokens > 0` 且 `cacheRead = 0` 时显示 `0%`，这表示已确认本次没有缓存读取，不是数据缺失。新会话只执行一次模型请求时，首轮冷启动没有可读取的缓存，出现 `0%` 属于正常情况。
- 没有有效 usage 或 `promptTokens = 0` 时缓存位置显示 `—`。resume 同样只使用本轮最近一次有效请求的快照。
- 折叠视图显示整数百分比，展开视图可以显示一位小数以及 `cacheRead` 和 `promptTokens` 的完整数值。

**上下文占用始终显示子会话最新的完整上下文快照，而不是把历次上下文快照相加。** 基础值采用最近一次有效 assistant 响应的 `usage.totalTokens`；若该值缺失或为 0，则使用 `input + output + cacheRead + cacheWrite`。`error`、`aborted` 和全零 usage 不覆盖最后一个有效快照，但这些响应的消耗仍计入用量和费用。分母来自该次实际模型的 `contextWindow`。

```text
contextPercent = contextTokens / contextWindow × 100
```

例如，agent `a` 第一次任务完成时有 200k 上下文，resume 后又增加了 100k。若没有发生 compaction，第二次完成后应显示 300k；模型窗口为 1M 时，工具行显示 `300k/1M (30%)`。这不是扩展手动计算 `200k + 100k`，而是 resume 后最后一次有效 assistant 响应的 `usage.totalTokens` 本身已经包含保留下来的历史上下文，其值应约为 300k。

- 每次有效 assistant `message_end` 都用新快照替换旧快照。若连续三次请求分别报告 100k、180k、250k，最终显示 250k，而不是把三个时间点的快照错误地加成 530k。
- 最近一次有效响应之后出现的工具结果会进入下一次请求上下文。使用与 Pi 相同的 `estimateTokens()` 按字符数估算这些尾随消息的 token，并加到基础快照上；这部分是估算值，不冒充 provider 报告的精确 usage。下一次有效响应到达后，再用新的完整快照替换“基础值加尾随估算”。
- resume 的 `tok/s` 只统计本轮新输出，但上下文占用显示恢复后的完整子会话；输出 token 和费用等消耗型指标可以按轮次累计，上下文快照不能这样累计。
- `compaction_end` 后可以使用结果中的 `estimatedTokensAfter` 更新快照，下一次有效 assistant 响应再替换它。若 compaction 没有提供估算值，上下文显示为未知，直到下一次有效响应，不能继续沿用压缩前的数值。发生 compaction 时显示压缩后的上下文，不再沿用压缩前的数值。
- 失败或中止响应不能把已经确认的有效上下文清零；后续工具结果仍按上述规则追加估算值。
- 已使用上下文数量无效时，分子显示 `?`；模型上下文总量无效时，分母显示 `?`。只要其中一个无效，无法计算的百分比就显示 `?%`。
- 两者都无效时显示 `?/? (?%)`；只有模型窗口无效时可显示 `36.8k/? (?%)`；只有已使用数量无效时可显示 `?/1M (?%)`。
- 失败和取消可以保留最后一次有效上下文快照；没有有效快照时再使用上述 `?` 占位规则。
- 折叠视图使用整数百分比和紧凑 token 数，展开视图可以显示一位小数及完整数值。

### 11.5 展开视图与界面边界

展开视图保留完整 prompt、`agent_id`、`run_index`、模型 ID、推理强度、工具活动、最终 Markdown 输出、错误诊断和完整用量。模型与推理强度同样使用 `模型id (思考强度)` 格式。默认工具行只展示第 11.3 节的核心摘要，不再额外堆叠这些字段。

渲染必须处理部分结果。流式更新可以合并到约 80ms 一次的刷新，但最终指标必须来自权威消息和持久运行记录，不能只依赖定时器中的临时文本。

扩展不调用 `setWidget()`、`setFooter()` 或自定义屏幕来创建 `main`/agent 运行时列表，不注册 agents 切换和 manage 快捷键。`/agents` 只输出按需文本诊断；所有持续进度都留在对话中的 `Agent` 工具行内。

## 12. 安全与上下文边界

1. 扩展与子进程拥有当前用户的操作系统权限，不是沙箱。
2. 项目级 agent 默认不启用；启用后仍须遵守项目信任和确认规则。
3. 工具 allowlist 只是工具暴露限制。只要 agent 拥有 `bash` 或可写扩展工具，就不能声称它严格只读。
4. 首版不允许嵌套委派，避免绕过全局并发、权限和失败归因。
5. 父对话不会自动传给 subagent。主模型必须提供自包含任务，并只复制必要上下文。
6. 图片等输入需要明确传递可访问的文件路径，并使用支持相应模态的模型。首版不承诺自动转发父会话中的内联附件。
7. 不把 API key、OAuth token、凭据文件内容或完整环境变量写入 TOML 目录、运行记录、工具输出和日志。
8. 子会话、提示词快照和事件流会持久保存，其中可能含有敏感代码和用户内容。私有目录应限制访问权限，记录保留时间，并只在用户明确删除或安全清理策略允许时移除。
9. resume 必须验证父会话所有权。父会话 fork 后采用写时复制，不能把不同分支或不同项目的新消息追加到同一子会话。
10. 所有运行都在创建时记录的 `ctx.cwd` 对应工作区中执行；resume 还要确认该目录有效。跨目录 cwd 和 worktree 留到后续设计，以单独处理信任与副作用边界。

## 13. 配置重载与会话生命周期

- 扩展加载时只注册同步能力，不在 factory 中启动长期进程或定时器。
- `session_start` 初始化配置、agent registry 和执行管理器，并从当前父会话分支及私有记录存储恢复可 resume 的 agent 索引。
- `before_agent_start` 重新计算父模型可见的运行时模型目录，并根据当前生效的配置快照提供已启用的 `agent_type` 目录。
- `/reload` 后生成新的全局配置快照；已经运行或已经创建的 agent 继续使用各自的不可变执行快照，但 resume 仍须通过当前 Agent 启用范围、模型可用性和 scoped models 检查。缩小启用范围本身不取消运行中的任务。
- `session_shutdown` 取消并等待本扩展拥有的活动子进程退出，保存最终状态，并清理不再需要的流式缓冲。持久子会话和可恢复记录必须保留。
- 父会话切换或分支切换时，不接管仍在旧父会话中运行的任务。新分支从持久记录重建 agent 索引，并在 resume 祖先 agent 时执行子会话写时复制。

提供 `/agents` 文本诊断命令，用于查看配置路径、agent 来源、全局启用和禁用状态、当前未发现但仍保留的启用条目、可用和不可用模型、scoped models 限制、当前运行数、持久 agent ID、运行轮次和子会话位置。该命令只输出一次性诊断信息，不创建 footer、widget、底部运行时列表或交互式管理面板。`/scoped-agents` 的临时多选界面用于修改全局名单，不提供运行时任务管理功能。

## 14. 测试与验收设计

### 14.1 单元测试

- `config.toml` 的 TOML 缺省值、非法枚举、未知 `version` 和原子重载；`model_pool.toml` 不设置顶层 `version`，非法字段和结构错误原子失败；
- `config.toml` 与 `model_pool.toml` 分文件解析，项目级 `scoped_agents` 配置被明确拒绝；
- `scoped_agents.enabled` 省略时启用全部类型、空数组禁用全部类型、非空数组只启用列出类型，并验证空白元素、去重、精确匹配、未发现条目保留、全部启用时删除字段和其他配置项不被命令覆盖；
- `/scoped-agents` 保存后当前会话仍使用旧快照，`/reload` 后才切换名单，写入失败不修改内存状态；
- 内置五种 `agent_type` 的定义和默认工具边界，以及内置、用户级与项目级 agent 的覆盖和冲突；
- 新建任务缺少 `agent_type` 时在 schema 边界直接拒绝，未知或禁用类型不会回退到 `generalist`；
- 路由提示词明确日志读取、筛选与统计使用 `explore`、常规探索优先小模型和较低推理强度、日志 subagent 只返回忠实且压缩的事实而不做归因、主模型不自动复核、日志发现不自动触发修复，以及代码改动由独立 `reviewer` 交叉审核相关影响；
- 模型 ID 精确匹配，禁止模糊回退；
- 模型池配置非空时，新建候选是 Pi 当前可用模型、scoped models 和已配置精确 model+thinking 的交集；即使主 Agent 组合未配置也不回退。模型池配置为空时，只接受运行时可用、scope 内且强度受支持的主 Agent 精确组合，拒绝其他模型和强度；组合与 label 唯一性在项目覆盖后仍成立，技术能力冲突时以 Pi 为准；
- 推理强度支持校验；
- 新建与 resume 两种模式互斥，单个与并行参数、label 唯一性和任务数上限正确；
- resume 拒绝运行中 agent、未知 ID、缺失快照和跨无关父会话的访问；
- 子会话 ID 冲突检测、持久记录重建和父会话 fork 后的写时复制；
- JSONL 分块、跨行读取、权威消息替换和损坏行处理；
- resume 只收集本轮新消息，不重复返回历史答案；
- 全局并发上限、单 agent 互斥、排队、部分失败、取消和超时；
- 每任务输出截断和每轮用量聚合；
- 使用可控时钟区分执行时间与模型生成时间，验证多轮 `tok/s` 计算；
- 缓存比例只取最近一次有效请求，验证 `0%`、数据缺失和多轮快照替换；
- 上下文只取最近有效快照，并验证工具结果尾随估算、失败响应保留最后有效值、compaction 更新及缺少估算时回到未知，以及已使用数量、模型窗口分别无效和两者同时无效时的 `?` 占位规则；
- 工具行在宽屏和窄屏下都保留类型、执行时间、`tok/s`、缓存比例与上下文字段。

### 14.2 集成测试

至少使用一个真实或可控的 Pi 测试 provider 验证：

1. 单任务使用工具参数指定的模型和推理强度，而不是 agent 文件中的字段。
2. 新建后通过 `agent_id` resume，子代理能够利用上一轮对话和已完成的修改。
3. 原模型仍被启用且可用时，resume 保持原 agent、工具、模型和推理强度，即使同名 Markdown 后来发生变化。
4. 原模型不在 Pi 当前可用列表或超出 scoped models 时，resume 明确失败，不利用旧快照绕过当前限制。
5. reload 和重新打开父会话后仍能根据持久记录 resume。
6. resume 只返回本轮新输出和新用量，失败时不把上一轮答案冒充为本轮结果。
7. 父会话 fork 后分别 resume 会复制子会话，两个分支不会写入同一文件。
8. 并行任务实际受全局并发上限约束，同一 agent 的并发 resume 会被拒绝。
9. 指定不可用模型时返回失败，且没有启动另一个模型。
10. provider 报错时保留错误和部分输出。
11. 一个并行任务失败时，其他任务仍能完成并返回结果。
12. 取消后所有属于该调用的进程都退出，不留下孤儿进程。
13. Windows 与 POSIX 环境下的可执行文件定位、路径、终止和持久文件清理均可用。
14. 子进程不会再次注册 `Agent`，不会发生递归委派。
15. 工具注册表和命令界面中不存在 `SubagentWorkflow`、`steer_subagent`、直接消息或 `@handle` 入口；`/agents` 只能查看状态和诊断。
16. `Agent` 工具行依次显示实际 subagent 类型、执行时间、按模型生成时间计算的 `tok/s`、最近一次请求的缓存比例，以及当前子会话的上下文 tokens、模型窗口和百分比；resume 不重复累计历史输出。
17. 宽屏与窄屏布局都保留核心指标；token 速度和缓存比例无数据时显示 `—`，上下文按无效字段显示 `?`，两者都无效时显示 `?/? (?%)`。运行中和结束后都不会出现底部 `main`/agent 面板、agents 切换或 manage 快捷键。
18. 在隔离的 agent 目录中启用 pi-model-calibrate，并为 subagent 模型准备与主模型不同的校准文件。真实 `--mode json -p` 子进程的最终请求包含且只包含一份对应 subagent 模型的 `model_calibrate` section，agent addendum 同时保留，主模型校准文本不会被复制进来。
19. 新建后修改校准文件再 resume，本轮使用最新校准内容，同时保持原 agent addendum、模型和推理强度不变；将文件改为空白后，下一轮不再包含该校准 section。
20. 未安装 pi-model-calibrate 或校准文件不存在时，新建和 resume 仍能正常运行，不产生伪造的校准内容。
21. 通过 `/scoped-agents` 禁用某类型后，当前会话在 `/reload` 前仍按旧名单处理；`/reload` 后该类型从路由目录移除，新建和已有 agent 的 resume 都返回 `agent_disabled`，且没有启动新子进程。
22. 禁用并 `/reload` 不会取消该类型已经运行的任务，任务仍能完成；用户显式取消时，现有取消流程仍能终止对应子进程。
23. 重新启用并 `/reload` 后，该类型恢复新建和 resume，resume 继续使用原执行快照；新会话无需额外 `/reload` 即可读取最新全局名单。
24. 模型池配置非空时，新建只接受运行时可用、scope 内且已配置精确 model+thinking 的组合，当前主 Agent 组合未配置也不能回退。空配置时，真实子进程只执行主 Agent 的精确模型与强度，不同组合在执行前失败。调整 `/scoped-models` 后，后续新建和 resume 按 Pi 最新状态校验，孤立配置不会启动模型。
25. 五种内置类型无需用户创建文件即可进入可用目录；启动后的工具范围与内置定义一致，`explore` 和 `reviewer` 不获得写文件或命令执行工具，路由提示词包含专业类型优先和谨慎使用 `generalist` 的规则。
26. 常规日志读取、筛选与统计使用 `explore` 和已配置的 `L0`/`L1` 组合，强度使用该组合的 thinking 且不得超出 `thinking_supported`；subagent 只返回关键原文、计数、时间范围和不同事实，通过重复项聚合减少文本，不输出根因推测。主模型根据这些事实直接解释和回答，不自动重复探索、发起 `reviewer` 或创建 `coder` 修复任务。
27. 代码实现完成后需要独立评审时，新建 `reviewer` 并传递原始目标、改动范围和已有验证结果；评审任务覆盖相关功能和回归风险，且不与 `coder` 自检或主模型重复阅读混为一谈。

### 14.3 首版验收场景

准备一个小型样例项目和一个受控模型池，完成以下端到端流程：

- 主模型把一个可拆任务拆成两个独立子任务，并分别选择合适模型；
- 界面同时展示两个任务的进度、实际模型和 agent ID；
- 主模型对其中一个 agent 提供新反馈并 resume，子代理保留上一轮上下文，返回递增的运行轮次；
- 另一个任务因指定不可用模型而失败，主模型在同一难度换用可用模型，或根据明确的不足证据提升一级并新建 agent；
- 新建和 resume 的工具结果及会话用量只记录一次，没有重复统计历史轮次；
- 测试结束时没有活动子进程，保留策略明确规定的可恢复会话和测试生成物均已清理。

## 15. 实施阶段建议

### 阶段一：配置与只读诊断

实现通用配置、模型池配置、五种内置 agent、用户与项目级 agent 发现、模型目录、`/agents` 和 `/scoped-agents`。先确认主模型看到的模型与可用 Agent 目录准确，并验证全局启用名单只在 `/reload` 后影响已开启会话，再启动真实委派。

### 阶段二：单个委派与 resume

实现 `Agent` 工具、提示词注入、持久子会话、不可变配置快照、运行记录、流式进度、结果和错误协议。重点验证模型参数优先级、无回退行为、resume 历史连续性、每轮结果边界和 pi-model-calibrate 兼容性。

### 阶段三：并行与完整生命周期

增加会话级队列、全局并发、单 agent 互斥、部分失败聚合、取消、超时、reload 后恢复索引和父会话 fork 后的写时复制，并覆盖 Windows 进程测试。

### 阶段四：完善展示与发布

增加 `Agent` 工具行的类型、执行时间、`tok/s`、缓存比例与上下文占用，完成宽窄终端布局、展开视图和按轮次用量统计，再补齐文档、配置示例及包发布元数据并执行完整测试和构建。不实现底部运行时 subagent 面板。

后续只有在首版流程稳定后，才评估后台任务、并行批量 resume、链式依赖、进程内 SDK 后端和 worktree。直接对话、`SubagentWorkflow` 和底部运行时 subagent 面板不在后续评估范围内。

## 16. 主要权衡与待讨论项

### 16.1 主模型路由与代码路由

当前方案把任务分析和模型选择交给主模型。这与用户提出的工作流程一致，也能利用上下文作出灵活判断，但不同主模型或不同运行可能给出不同选择。TOML 能保证元数据一致，却不能保证路由结果完全确定。

首版不实现 `RoutePolicy`、固定任务分类器或自动评分器，具体调度始终由主模型决定。后续若要引入可重复的代码路由，需要另行讨论，不能悄悄改变当前显式模型参数的语义。

### 16.2 持久子进程与进程内会话

持久子进程后端能够满足 resume，同时保持每轮执行的隔离和统一事件协议。代价是每轮都要启动新进程，而且扩展必须自行维护会话索引、不可变快照和父分支所有权。

进程内 SDK 后端可以减少进程启动并支持常驻会话，但需要自行处理资源加载、dispose、动态工具限制和扩展隔离。首版只实现持久子进程后端；如果以后需要支持大量常驻 agent，再依据真实瓶颈评估 SDK 后端，不借此增加直接对话能力。

### 16.3 模态元数据的实际作用

首版通过 `prompt` 传递文本任务说明。合并后的模型池配置可以记录图像等模态，但实际能力以 Pi 报告为边界，父会话中的内联附件也不会自动进入子进程。因此模态信息首版主要用于选择能读取图片文件的模型。若要完整支持内联图片、音频或视频，需要另行设计附件提取、临时存储、大小限制和生命周期。

### 16.4 仍需确认的产品选择

1. 首版是否同时提供项目级 TOML 覆盖，还是先只允许用户级配置。
2. 实际模型池需要逐组确认哪些 `L0` 至 `L3` 难度和标志性能力；不能从价格、参数量或规模推断。
3. 持久子会话采用永久保留直到用户删除，还是提供可配置但默认关闭的自动清理策略。

这些选择不妨碍先实现配置与单个委派，但会影响公开工具和文档的稳定承诺。

## 17. 参考资料

以下资料均已在本机核对；路径中的 Pi 版本号会随安装版本变化。

- 官方 subagent 示例说明：`C:\Users\cnzys\.pi\agent\install\releases\1.10.0\node_modules\@earendil-works\pi-coding-agent\examples\extensions\subagent\README.md`
- 官方 subagent 执行器：同目录下的 `index.ts`
- 官方 agent 发现逻辑：同目录下的 `agents.ts`
- 官方 agent 示例与 workflow prompts：同目录下的 `agents/` 和 `prompts/`
- Pi 扩展 API：`C:\Users\cnzys\.pi\agent\install\releases\1.10.0\node_modules\@earendil-works\pi-coding-agent\docs\extensions.md`
- Pi 会话参数：`C:\Users\cnzys\.pi\agent\install\releases\1.10.0\node_modules\@earendil-works\pi-coding-agent\docs\cli.md`
- Pi CLI 与 JSON 事件流：同目录下的 `cli-integration.md` 和 `json.md`
- Pi SDK：同目录下的 `sdk.md`
- pi-subagents 的 resume 与父分支处理：`C:\Users\cnzys\.pi\agent\npm\node_modules\@tintinweb\pi-subagents\src\agent-runner.ts` 和 `agent-manager.ts`
- Pi 包结构：同目录下的 `packages.md`
- pi-subagents 0.27.0：`C:\Users\cnzys\.pi\agent\npm\node_modules\@tintinweb\pi-subagents\src\`
- pi-model-calibrate 源码：`F:\project\selfp\pi-model-calibrate`
- pi-model-calibrate 入口与注入实现：同目录下的 `index.ts` 和 `src/model-calibrate.ts`
- kimi-code 源码：`F:\project\gitp\kimi-code\`
- kimi-code 多智能体提示词：`C:\Users\cnzys\.kimi-code\SYSTEM_CN.md`
- kimi-code 模型池参考：`C:\Users\cnzys\.kimi-code\config.toml`
- 用户提供的底部运行时面板截图：`C:\Users\cnzys\AppData\Local\Temp\pi-clipboard-5b927ba0-4ceb-4801-9afe-6b135f4cd7bb.png`
- 用户提供的 `Agent` 工具行截图：`C:\Users\cnzys\AppData\Local\Temp\pi-clipboard-315ad47d-094c-41ae-966a-9dbd12433326.png`
- 用户提供的 kimi-code 三个独立 `Agent` 调用截图：`C:\Users\cnzys\AppData\Local\Temp\pi-clipboard-db39785e-2a8e-46a4-9fff-e91d971c45df.png`

两张界面截图位于临时目录，只作为本次设计讨论的依据，路径可能在系统清理后失效。
