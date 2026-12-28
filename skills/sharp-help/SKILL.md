---
name: sharp-help
description: 提供 pi-sharp-agents 的当前用户帮助，解释 Agent 委派、模型与 agent 选路、resume、run_service 开发服务运行、配置文件、子进程扩展白名单、内置 agent、随包 skill 和斜杠命令；用户询问如何使用、配置、排查或恢复 pi-sharp-agents 时使用。
disable-model-invocation: false
---

# pi-sharp-agents 使用帮助

本 skill 面向 pi-sharp-agents 用户，说明当前扩展的使用方法。Pi 会在问题匹配时自动加载它，也可以显式调用：

```text
/skill:sharp-help
/skill:sharp-help 如何配置项目级模型池？
```

回答配置路径、字段、合并规则、scope 或自定义 agent 文件的问题前，先阅读 `references/configuration.md`。回答内置 agent 默认职责、默认工具或随包 skill 的问题前，先阅读 `references/agents-and-skills.md`。回答 `run_service` 的定位、参数、服务生命周期、日志、TUI 状态、`/serv` overlay 或崩溃恢复问题前，先阅读 `references/run-services.md`。问题同时涉及多类内容时，阅读对应的多份文件。

## 文档分层与权威来源

委派说明分三层：

- **API 短描述**：`Agent` 工具 `description`、参数 schema 与字段 `description`、一行 `promptSnippet`，说明调用形状、必填字段、取值来源、最小示例和简短错误恢复规则；字段数量、长度与字符限制以这一层和 schema 为唯一权威。
- **工作流**：`resources/routing.md` 注入的静态 routing section，规定何时委派、Explore/Worker/Reviewer 流程、并行与 resume 策略、模型选路和阻塞处理，不复述字段约束。
- **参考与排障**：本 skill、`references/` 下的参考文件与仓库 `README.md`，提供完整字段表、`prepareArguments` 兼容语义、错误阶段与 `kind` 表、重发守卫行为与诊断计数、配置和排障；按需查阅。

调用格式与参数约束以工具描述和 schema 为准，工作流规则以 routing 为准，完整语义与排障以参考层为准。

## 委派由谁决策、由谁执行

主 Agent 负责理解需求、拆分独立任务并选择路由。它根据扩展注入的“当前启用的 Agent”“当前可用模型（委派候选）”目录和 routing 规则，为每个新建任务明确选择 `mode: "create"`，并明确：

- 精确的 `agent_type`；
- 完整的 `provider/modelId`（取自委派候选目录的同一条候选记录）；
- 单值 `thinking`（精确复制同一条候选记录的 `thinking=` 值）；
- 与用户语言一致的任务标题 `label`；
- 自包含的任务说明 `prompt`。

`Agent` 工具负责校验这些参数、执行子进程并返回结果。扩展不会根据任务内容自动分类后更换模型，不会省略显式路由参数，也不会在失败后自动替换模型、重试或升级难度。

修改任务按条件 Explore → `coder`/`documentalist` Worker →（需要时）`reviewer` → 主 Agent 交付执行报告执行。需求模糊、矛盾、边界或验收不清，存在需用户拍板的取舍，跨模块或涉及多子任务契约耦合、架构选型、根因不明的故障，或者用户明确要求先做 Explore/完整方案时，先委派 `explore`。只有用户已给出精确目标文件（或极小且明确封闭的文件集合）、明确行为/修改内容和可检验的验收标准，且不涉及跨模块协调、架构选型、根因不明、需求歧义/冲突或关键取舍，用户也未明确要求先做 Explore/方案时，才可直接把局部任务契约派给对应 Worker。主 Agent 不亲自写源码或文档。

是否委派 `reviewer`：

- **必须委派**：跨模块改动、行为影响较大、需求模糊、权限或安全相关，或 Worker 自检不足以覆盖风险时，必须委派 `reviewer` 审核，并在 `reviewer` 明确“审核通过”后交付。
- **无需委派**：低风险、边界明确的局部修改，Worker 自检充分并在交接中说明修改内容、验证命令与结果后，可直接交付，不强制委派 `reviewer`。
- **主 Agent 自行判断**：介于上述两者之间时，由主 Agent 判断是否需要独立检查；需要就委派 `reviewer`，不需要就跳过。

主 Agent 不增加一道实质检查：认为需要独立检查时委派 `reviewer`；决定不委派时，相信 Worker 自检与交接报告并交付，不亲自检查实际 diff 或独立复核。

首次审核新建且单独成批、Explore `output_file` / 直接局部任务契约审核依据、审核不通过后的返工与复审规则，仅在本次决定需要 `reviewer` 时适用。

Explore 路径中，`explore` 只读分析需求与项目现状并设计执行方案；遇到不明确问题时返回问题清单请求“替我询问用户”，主 Agent 代 Explore 向用户询问后 resume 原 `explore`（可反复多轮，直到形成明确的最终执行方案），不自行替用户做需求决策。“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是 `agent_type`：调用时仍填写精确的 `coder`、`documentalist` 等类型，并尽可能拆成职责与文件边界清晰、无共享可变状态和同批冲突的独立小任务并行执行（不为拆分而拆分，有依赖则分批串行）。需要 reviewer 时，Worker 自检后首次新建 `reviewer` 并单独成批调用（subagent_arr 仅含这 1 个任务，不与其他任务或其他首次审核 reviewer 混批）。需要 Reviewer 时，首次审核依据分两种：Explore 路径的首次 reviewer 审核在 prompt 中附上 Explore 最终方案原文文件的真实绝对路径（工具返回头部的 `output_file`）、关键验收摘要、改动范围与验证结果，Reviewer 先用 `read` 读全原文再审，方案残缺、截断或无法完整读取时不得通过；直接局部路径不得伪造 Explore `output_file`，也不写假方案 `.md` 凑路径，而是在自包含 prompt 中写明 `【审核依据类型】直接局部任务契约`、用户原始目标与已确认决策、精确目标文件、明确行为/修改内容、验收标准、改动范围与验证结果，关键信息缺失或矛盾时审核不通过。需要 Reviewer 且审核不通过时，按归属 resume 原 Worker 修复、再 resume 原 `reviewer` 复审；需要 Reviewer 时，Reviewer 明确审核通过后才由主 Agent 向你交付任务执行报告；未委派 Reviewer 时，主 Agent 直接按 Worker 自检与交接报告交付，不亲自检查实际 diff 或独立复核。

纯读取、检索、解释、日志统计和只读调研只进行只读委派并由主 Agent 汇总回答，不创建 Worker，也不追加 `reviewer`；`explore` 对纯事实检索直接返回事实，不强行出方案或追问。外部资料调研不能交给没有外部工具的 `explore`，应选择具备相应工具的专业类型。文档撰写、修改、重构和审校交给 `documentalist`，源代码、测试和运行配置交给 `coder`，没有更合适的专业类型时才使用 `generalist`。子 agent 不得继续委派。

同一轮已经确定且彼此独立的 create/resume 任务，应尽可能收集到同一个 `subagent_arr`，只调用一次 `Agent`，让界面把该批任务显示为一棵多节点树。存在结果依赖、需要串行返工或需要对同一 agent 连续 resume 时，必须按依赖顺序分次调用，不能为了合并而并行。需要首次新建 reviewer 审核时须单独成批调用，不与上述同轮任务合并进同一个 subagent_arr。

## 新建委派的模型候选

合并后的 `model_pool.toml` 含配置条目时，已配置新建候选必须同时满足三个条件：

1. 基础模型位于 Pi 当前运行时可用列表；
2. 基础模型被当前 `scopedModels` 允许；
3. 精确的 `model + thinking` 已配置，且 Pi 运行时支持该 thinking。

空 scope 表示不限制基础模型。非空 scope 也只限制基础模型，scope 条目附带的 `thinkingLevel` 不是委派的 thinking 白名单。只要按上述硬限制过滤后存在至少一个可执行已配置组合，就只在这些组合中按模型等级与标签规则选择，不启用主 Agent 回退（即使当前主 Agent 的组合没有配置）。

委派候选目录（`sharp_agents_models` section）逐项提供该组合精确可用的 `thinking` 以及来源、label 与模态，不展示 `thinking_supported`。新建任务的 `model` 与 `thinking` 必须从同一条候选记录精确复制：`model` 等于该记录的 `model=` 值，`thinking` 等于该记录的 `thinking=` 值；不得从运行时基础模型目录或 `thinking_supported` 自选、跨记录拼接或猜测。

过滤后可执行已配置组合为空时（合并后的模型池为空，或非空池中的条目全部超出 scope、模型运行时不可用或 thinking 不受支持而成为孤立配置），才可能使用主 Agent 回退。唯一候选是当前主 Agent 的精确 `ctx.model + ctx.thinkingLevel`，并且 `ctx.model` 与 `ctx.thinkingLevel` 均须存在，模型仍须运行时可用、位于 scope 内、支持该强度。目录以 `source=main-agent-fallback` 标记它；它没有 `level`，也没有从标签文件派生的 `tags`，不参与已配置组合的等级与标签筛选，不能改用其他模型或主 Agent 的其他强度，也不会被自动改派。配置解析失败（原子失败）时没有候选，也不启用主 Agent 回退。resume 忽略模型池与主 Agent 回退，沿用 runtime-only 规则。

扩展另注入独立的 `sharp_agents_runtime_models` section，标题为“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”。该目录不受 scope 和模型池限制，只供 `sharp-write-model-pool` 展示和接受配置候选，不是可执行委派目录；该目录保留的 `thinking_supported` 只供配置助手使用，主 Agent 不得据此选择委派模型或 thinking。四个固定 section 的排序、缓存限制与刷新边界见 `references/configuration.md`。

模型在调用前从 `Agent` 工具 `description`、参数 schema 的字段 `description` 和一行 `promptSnippet` 获取调用约束；运行期纠错以工具返回 `content` 中的错误消息为准，不能只依赖 `details`。工具声明也随请求发送并占用 token，精简收益来自去重，不是把长文从 system 原样搬到工具声明。

## 模型等级、标签与硬限制

模型池中的 `level` 是固定 `model + thinking` 组合的“模型组合等级”（简称模型等级），必须写为精确单值字符串，例如 `level = "M2"`，只接受精确 `M0`、`M1`、`M2`、`M3` 之一；同一模型不同 thinking 可以配置不同 `level`。旧 `max_supported_task_difficulty`、旧 `difficulty`（含难度数组和旧标量写法）、已废弃的内嵌能力字段以及 `level` 中的旧 L 值（如 `"L2"`）均被严格拒绝，出现会使配置加载原子失败；须手动迁移并重新按组合定级，不做自动换算。

模型等级 `Mn`（ModelLevel N）描述模型组合能力，任务难度 `Tn`（TaskLevel N）只描述任务本身，两者不等同于 thinking：

| 模型等级 | 含义                                                                                    |
| -------- | --------------------------------------------------------------------------------------- |
| `M0`     | 几乎无思考能力的小模型                                                                  |
| `M1`     | 有一定思考能力，但参数量不大、长任务表现欠缺                                            |
| `M2`     | 主流中高档模型，bench 表现不错，长任务优于 `M1`，可胜任大多数困难任务，是模型池绝对主力 |
| `M3`     | 旗舰顶级模型，因资费/额度限制一般不轻易使用，用于拔高整个模型池的能力上限               |

| 任务难度 | 含义                                                           |
| -------- | -------------------------------------------------------------- |
| `T0`     | 简单信息检索、日志筛选与统计、文本翻译等不太依赖思考能力的任务 |
| `T1`     | 风险低、规则明确或实现路径清晰的工程任务                       |
| `T2`     | 需要较强推理、综合分析或架构判断的任务                         |
| `T3`     | 极高难度或极高风险的任务                                       |

目录中的已配置组合展示为 `level=M2`（标签展示为 `tags=图片识别`）。普通路由在硬限制过滤后的可执行已配置组合中按以下顺序选择：`Tn` 优先 `Mn`，无同级就近向上 `M(n+1)..M3`，同级和更高都没有时允许就近向下 `M(n-1)..M0` 兜底。完整偏好顺序为：

- `T0`：`M0` → `M1` → `M2` → `M3`
- `T1`：`M1` → `M2` → `M3` → `M0`
- `T2`：`M2` → `M3` → `M1` → `M0`
- `T3`：`M3` → `M2` → `M1` → `M0`

因此 `T3` 任务在没有可用 `M3` 时允许降级选 `M2`、`M1`、`M0`；模型等级只决定偏好顺序，不构成承接准入限制，`T3` 也不限定只能使用 `M3`。“只有任务本身就是 `T3` 时，首次任务定级才能直接定为 `T3`”是任务定级约束，不是模型选择限制。同一等级内多个候选再按模态、thinking 与任务适配度选择。

目录中的 `tags` 来自用户级 `<agent-dir>/sharp-agents/model-tag.toml` 的 `tags` 字段。扩展按完整 `provider/modelId` 精确派生内部 `tags`，同一模型的所有 thinking 组合继承同一个数组；`tags` 不写入 `model_pool.toml`。标签文件非法会使运行时配置加载原子失败。

`tags` 只记录图片识别等确有区分度的标签，普通任务类型不作标签，没有标签时为 `[]`。标签路由先应用硬限制并筛选标签匹配组合：任务有标签需求时，若 `tags` 覆盖该需求的可执行已配置组合集合非空，只在标签集合内按上述等级顺序选择（允许低等级标签组合兜底，例如 `level=M1` 且 `tags` 含“图片识别”的组合可承接 `T2` 图片任务）；只有标签匹配集合为空时，才回退普通可执行已配置候选按同一顺序选择。任务无标签需求时直接在普通可执行已配置候选中按上述顺序选择。主 Agent 回退项没有 `level` 和 `tags`，不参与上述筛选。等级选择、降级与标签路由都不能绕过 scope、运行时可用性、运行时模态、组合 thinking 受运行时支持、配置存在性或 `agent_type` 等硬限制。目录中的 `modalities` 是模型池配置与 Pi 运行时输入模态的交集。

修改 `model-tag.toml` 后无需重建模型池，但修改 `model-tag.toml` 或 `model_pool.toml` 后都须先等待所有排队和运行中的任务结束，再执行 `/reload`；重载会取消这些任务。修改 `config.toml` 的 `[model_pool]` 排除项后，需要重新调用配置助手全量重建模型池再 `/reload`。`model-tag.toml` 与 `[model_pool]` 排除项由用户手动维护，配置助手只读取，不创建或修改 `config.toml` 与 `model-tag.toml`。

## 新建与 resume

`subagent_arr` 是必填调用参数，每一项可以是新建任务，也可以是 resume 任务。每项必须显式提供 `mode`，严格取 `"create"` 或 `"resume"`；字段名是 `mode`，不是 `running_mode`。参数先经 `prepareArguments` 处理，再进入 Pi schema 校验和 `execute`；`mode` 缺失、空串、非字符串或非法值（含只传 `running_mode`）会在 schema 阶段被拒绝，不根据 `resume` 推断模式，不 trim，也不忽略大小写。数组可以包含一个任务，也可以包含多个相互独立的任务；支持纯新建、纯 resume 或混合数组，同批任务保持原始顺序并共享一次批次执行，同一数组内的任务标题必须唯一。没有真实现存 `agent_id` 时必须使用完整 create。严禁虚构 ID。

两种模式的完整形状为：

- create：`{mode:"create",label,agent_type,model,thinking,prompt}`。
- resume：`{mode:"resume",label,resume,prompt}`。

| 字段         | 类型   | 必填模式       | 约束与默认值                                                                                                                                                                                                            |
| ------------ | ------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`       | string | create、resume | 只接受精确 `"create"` 或 `"resume"`；无默认值，不 trim、不忽略大小写、不从 `resume` 推断                                                                                                                                |
| `label`      | string | create、resume | 本轮任务标题，无默认值；用户语言、单行无 `\r`/`\n`/NUL、trim 后 1–80 字符，同一批次内唯一。create schema 按原串 `1..80`，resume schema 只按原串 `minLength: 1`，后者由 execute 检查 trim 后长度；建议 20 字内不是硬上限 |
| `agent_type` | string | create         | 当前启用目录中的精确类型，无默认值                                                                                                                                                                                      |
| `model`      | string | create         | 从当前委派候选目录的同一条记录复制的精确 `provider/modelId`，无默认值；resume 继承原模型                                                                                                                                |
| `thinking`   | string | create         | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 之一，无默认值；必须精确复制同一条候选记录的 `thinking=` 值，不得从运行时基础模型目录或 `thinking_supported` 自选；resume 继承原强度                          |
| `prompt`     | string | create、resume | 本轮完整、自包含指令，无默认值，不能为纯空白                                                                                                                                                                            |
| `resume`     | string | resume         | 当前父会话可见、非排队/运行中且有磁盘持久会话文件的真实 `agent_id`，无默认值；create 不接收此字段                                                                                                                       |

`mode` 合法后，运行时按模式白名单复制到新任务数组，不修改原始输入。create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段；resume 只保留 `mode`、`label`、`resume`、`prompt`，不保留 `agent_type`、`model`、`thinking` 或未知字段。`running_mode` 不属于任何模式白名单，不能代替 `mode`。

最小新建示例：

```json
{
  "subagent_arr": [
    {
      "mode": "create",
      "label": "梳理认证模块",
      "agent_type": "explore",
      "model": "provider-a/small-model",
      "thinking": "low",
      "prompt": "只读调查认证模块，返回相关文件、入口函数和调用关系，不要修改文件。"
    }
  ]
}
```

只有当前父会话可见 records 中存在该 `agent_id`、当前不在排队或运行中，且存在持久化子会话文件（`sessionFile` 且磁盘文件存在）时，才能用该真实 ID resume；上一轮 `failed` 或 `aborted` 但已落盘持久子会话也可以 resume，不要求上一轮 `status === 'completed'`。预检失败且从未创建 AgentRecord 的任务没有真实 ID（诊断中显示 `(not created)`），必须完整 create。最小恢复示例中的尖括号内容必须替换为真实 ID，不得原样提交：

```json
{
  "subagent_arr": [
    {
      "mode": "resume",
      "label": "修复登录接口类型错误",
      "resume": "<从上一次已持久化的运行结果中复制的真实 agent_id>",
      "prompt": "根据最新类型错误继续修复登录接口。保留上一轮修改，运行受影响的类型检查，并返回本轮新增改动和验证结果。"
    }
  ]
}
```

`label` 是本次运行的任务短标题，不是模型池的派生组合 label；`prompt` 是本轮完整、自包含的指令。建议任务标题尽量控制在 20 字以内（推荐值，不是硬上限），长度、单行与批次唯一性约束见上表。create 的 `agent_type`、`model`、`thinking` 分别指定精确启用类型、从同一条候选记录复制的精确 `provider/modelId` 与 `thinking=` 值。resume 的 `resume` 必须指向当前父会话可见 records 中已存在、非排队/运行中且有持久化子会话文件的真实 `agent_id`，并沿用历史 agent 配置，不重新指定 `agent_type`、`model` 或 `thinking`。并行任务不得修改相同文件、共享可变状态或依赖彼此结果。同批合法任务一次执行并返回同一个结果数组，结果顺序与任务数组一致，界面在该 `Agent` 工具调用内显示一棵多节点树。

链路顺序是 `prepareArguments` → Pi schema 校验 → `execute`，`AgentParams` 严格 schema 不变：

- `mode` 缺失、空串、非字符串或非法值（含只传 `running_mode`）时，schema 阶段返回 Pi 的 `Validation failed for tool "Agent": ...` 错误文本，不进入 `execute`，不返回扩展的 `invalid_request` 结果数组。
- `mode` 合法后，prepare 按白名单复制到新任务数组，不修改原对象；除 `mode` 外的允许字段中，非字符串值与精确空串 `""` 被剔除，跨模式字段与未知字段被丢弃（不报错）。随后 schema 拒绝必填字段缺失（含被剔除后缺失）、create `label` 原始长度大于 80、`thinking` 不在 `off,minimal,low,medium,high,xhigh,max` 枚举内（含 `thinking: "   "`）等。schema 失败返回 `Validation failed for tool "Agent"`（含字段路径与 prepare 后参数），工具错误本身不会给出完整 create 形状模板，整次调用不执行任何子任务；重复 schema 失败时的补充纠正由重发守卫在下一次模型请求前追加，不附在错误文本中。纯空白字符串（如 `" "`）不会被 prepare 剔除。
- 通过 schema 后进入 `execute` 预检：单任务预检失败（纯空白字符串字段如 `label`、`agent_type`、`prompt`、`model`、`resume` 为 `" "` 等；`thinking` 纯空白过不了枚举 schema；`label` 含 `\r`/`\n`/NUL；resume `label` trim 后长度大于 80；批次内 trim 后 `label` 重复使重复项失败等）按单项返回 `invalid_request`，同批其他合法任务照常执行。提示模板按分支区分：create 的必填字段纯空白与 create `label` 含换行/NUL 错误附带 `CREATE_SHAPE_HINT`（完整 create 形状 `{ mode: create, label, agent_type, model, thinking, prompt }`，提示省略 `resume`）；resume 的 `resume` 纯空白（`第 N 个任务必须提供 resume`）与后续执行预检中的 `unknown_resume` 错误附带 `RESUME_OR_CREATE_HINT`，同样包含完整 create 形状模板，提示改用真实 `agent_id` resume 或改用 `mode=create` 完整新建且不得虚构 ID。仅 resume 的 `prompt` 纯空白（`…必须提供 prompt`，前缀为任务 `label` 或 `第 N 个任务`）、label 非法或重复 `label` 的错误不附上述形状提示；schema 阶段错误也不附这些扩展提示。
- 任务数上限是批次级预检：任务数超过配置 `max_tasks_per_call`（且不超过 schema 的 8 项上限）时，整批拒绝执行，返回结果数组中所有项均为 `invalid_request`（消息为 `任务数必须在 1 到 N 之间`），不会只执行合法项（超过 8 项则由 schema 阶段直接拒绝）。

为了减少同一 schema 错误被原样重发，扩展记录 `Agent` 的 schema 失败：首次失败只记录；同一失败签名第二次出现后，在下一次模型请求前追加一条一次性纠正消息，提示对照 `Received arguments` 修正缺失或非法字段并给出正确形状。该消息只提示，不会自动重试、补全参数或代替主 Agent 执行；后续 `Agent` 调用成功或失败签名变化后重置状态。扩展在 `/agents` 诊断中统计 `schemaRejected`（schema 校验拒绝次数）与 `identicalResend`（同签名重复失败次数）。这些机制只降低原样重发和部分参数错误，不能根除模型参数错误。

非空但未知或不可见的 `resume` ID 返回 `unknown_resume`，绝不自动新建；应改为使用真实 ID 续跑，或提交完整 create。严禁虚构 ID。

resume 必须提供根据本轮任务重新生成的 `label`，并沿用创建时的 agent 定义快照、工具、模型和 thinking。不可变快照的安全例外是：对早期缺少禁止委派提示或委派工具剔除的历史快照，resume 先核对快照一致性，再追加 `SUBAGENT_DELEGATION_NOTICE` 提示段、从快照工具剔除 5 个委派工具，并同步写回 `prompt.md` 与 `record.json`；模型、thinking、agent 类型、`AgentRecord.label` 和历史 run 均不改。`label` 使用用户语言，高度概括本轮任务，不得复用旧标题；`prompt` 仍是本轮完整指令。resume 只返回本轮新增结果，并把新标题保存到本轮 `AgentRun.label`；`AgentRecord.label` 仍保留创建时的原始标题，已有历史 run 的 label 不改写。恢复只依赖 `agent_id` 查找会话，`label` 不参与会话查找；跨父会话 fork/clone 后的 resume 同样必须提供本轮新标题。

同一批次中，不同 agent 的 resume 可以并行；同一 agent 的多轮 resume 必须串行，不能为了合并同时提交。

resume 忽略模型池条目和主 Agent 回退，准入要求 records 中存在该 `agent_id`、当前不在排队/运行中（否则 `resume_busy`）、存在持久化子会话文件（否则 `resume_unavailable`），未知 ID 返回 `unknown_resume`，不要求上一轮 `status` 为 `completed`；同时重新检查当前运行时模型可用性、scope、原 thinking 支持、agent 启用状态、当前扩展白名单、工作目录、项目信任和项目 agent 确认。扩展白名单不冻结到旧 agent record；后续修改模型池不会单独阻止 resume，也不会改写旧快照（上述早期快照安全归一化除外），但删除扩展后可能因原 provider 或工具不可用而失败。配置整体损坏、快照缺失或原 agent 被禁用仍会失败。

### 运行期错误 kind 与恢复

以下 `kind` 通过失败 run 的 `content` 返回；具体消息优先于本表。

| `kind`                 | 含义与恢复方向                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid_request`      | 单项形状、字段或标签预检失败；同批其他合法项继续，批次数超配置上限时整批拒绝                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `configuration_error`  | 配置未初始化或原子加载失败；修正磁盘配置并等待任务结束后 `/reload`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `unknown_agent`        | 类型不存在；从当前启用目录选择精确类型                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agent_disabled`       | 改选当前启用类型。用户修改磁盘启用名单后须等待所有任务结束再 `/reload`，重载会取消排队和运行中的任务；错误消息不要求模型调用交互式 `/scoped-agents`                                                                                                                                                                                                                                                                                                                                                                                                                |
| `nested_delegation`    | 子 agent 不得继续委派；把后续需求返回主 Agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `project_agent_denied` | 项目 agent 的信任或执行确认未满足；检查信任与确认结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `unknown_resume`       | ID 未知或不可见；使用真实 ID，或携带自包含 handoff 完整 create                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `resume_busy`          | agent 忙碌或同批重复 resume 同一 ID；等待后按依赖顺序重试                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resume_unavailable`   | 持久会话缺失、快照损坏/缺失、快照安全归一化失败，或工作目录不一致/已失效；按具体原因恢复，需变更配置时完整 create                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `model_unavailable`    | create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`；resume 沿用原配置，失败多因运行时可用性或 scope 变化                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unsupported_thinking` | create 从当前候选目录的同一条候选记录复制精确 `model`/`thinking`；resume 必要时携带 handoff 新建                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `spawn_failed`         | 检查 provider、扩展白名单与运行环境                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `provider_error`       | 按 provider 错误证据排查，不自动换模型                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `model_mismatch`       | 返回模型与请求不一致；保留证据排查 provider 或运行时                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `timeout`              | 超过任务超时；若原 `agent_id` 可 resume（持久化子会话文件存在），优先用真实 `agent_id` 携带本轮新 `label` 和自包含 `prompt` resume，让原 Worker 利用已有上下文、部分结果和文件改动继续完成任务。resume 是仍受 `execution.task_timeout_sec` 约束的新运行，不是绕过超时，扩展不会自动重试；不要机械无限 resume：多次超时无实质进展、任务需要拆分、工具/环境阻塞或原配置不适用时，按证据拆分任务、修复阻塞或等待所有任务结束后修改配置并 `/reload`，需更换模型/配置时携带完整 handoff 新建。原会话不可 resume 时携带完整 handoff 新建；超时本身不是模型能力不足的证据 |
| `output_limit`         | 拆分任务或要求结构化摘要                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `aborted`              | 确认取消原因后重新委派                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `unknown_failure`      | 依据完整失败证据报告，不猜测原因                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 子进程扩展白名单

白名单只配置在用户级 `getAgentDir()/sharp-agents/config.toml` 的 `[subagent].extensions`，可省略，默认 `[]`；扩展不新增 `settings.toml`。项目级 `.pi/sharp-agents/config.toml` 只要出现 `[subagent]` 表，即使为空也会报错，避免项目扩大子进程扩展权限。

默认禁用第三方和自动发现的扩展，但 Pi 1.10.0 的 `builtin:llama.cpp`、`builtin:codemode`、`builtin:tool-search`、`builtin:mcp` 始终自动加载，无需写入白名单。子进程先传 `--no-extensions`，再显式用 `-e` 依次加载这些内置扩展、内置模型校准入口（`src/calibrate-extension.ts` 绝对路径，位于 4 个内置扩展之后、白名单之前，自动去重）、服务运行 companion 入口（`src/run-service-extension.ts` 绝对路径）和白名单项。服务 companion 内置注册 `run_service`，无需用户白名单。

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

白名单项支持 5 类来源：`npm:` 包源、`git:` 仓库源、`https://` 源（必须精确小写 `https://` 开头）、`file://` 本地文件 URL 和本地路径（相对路径以 `config.toml` 所在目录为 base，`~` 扩展到用户 home，支持绝对路径与 Windows `C:\`/`C:/` 盘符路径）。`file://` 来源必须以小写 `file://` 开头且能转换为绝对本地路径，用 `fileURLToPath` 转为本地绝对路径（支持 `file://localhost/` 和 `%20` 等编码解码），并与 `./`、`~/`、绝对路径按最终解析出的路径字符串一起规范化去重（保留首次出现顺序，不做 realpath，不要求文件在磁盘存在）。`builtin:` 条目仍最先专属拒绝；`http:`/`http://`/`ssh:`/`github:` 等其他协议、大小写或拼写变体（如 `HTTPS://`、`NPM:foo`、缺 `//` 的 `https:github.com/...`、单斜杠 `https:/...`、缺冒号的 `https//...`）、SCP `git@...`（如 `git@github.com:org/repo.git`、`git@host:path`）以及 `file:` 非 `file://` 形式或畸形 URL（如 `file:./relative.ts`、`file:/single.ts`、带端口 `file://localhost:99/x`、非法百分号编码 `file://%zz`、编码斜杠 `%2F` 等）都在配置加载阶段直接拒绝。含 scheme/SCP 歧义的裸相对路径（如 `foo:bar.ts` 或含 `@` 的路径）用 `./` 或 `dir/` 前缀规避（如 `./foo:bar.ts`、`dir/foo:bar.ts`、`./a@b:c.ts`）。字符串必须已 trim，解析时去重；空值、首尾空白、换行或 NUL 同样使配置校验失败。任何条目错误都在配置加载阶段使整份配置原子失败：`snapshot` 不生成，新建与 resume 在 `execute` 前直接返回 `configuration_error`，而非子进程启动后失败。

未配置时，自定义 provider、`pi-rewind` 等第三方扩展不会加载（内置模型校准除外，它默认在主、子进程加载）；模型、provider 或工具依赖扩展时必须显式加入白名单。内置 MCP 仍保留，且 `--exclude-tools` 对所有子进程生效，只排除 `Agent`、`subagent`、`SubagentWorkflow`、`steer_subagent`、`send_subagent_message` 5 个继续委派工具，不再排除 `mcp__*`。MCP 工具是否注册、激活声明与可调用由服务器 `exposure`、agent `tools` 列表（是否点名 MCP 工具、`codemode`、`tool_search`）及 Pi 规则决定。内置 `explore`、`coder`、`reviewer`、`documentalist` 的默认 `tools` 不含 MCP 工具、`codemode`、`tool_search`，因此默认配置下 MCP 工具不激活、不向模型暴露，也不能经 `codemode` 或 `tool_search` 间接调用（内部注册表中仍可能保留这些工具记录，并非不会加载或不进注册表）。`generalist`（省略 `tools`）或显式加入相关工具的自定义 agent 可按 exposure 规则使用 MCP。权限与只读边界主要靠 `tools` 配置而非全局排除全部 MCP；工具 allowlist 不是操作系统沙箱，不要依赖 skill frontmatter `allowed-tools` 做权限限制。`pi-rewind` 即使加入白名单，子进程仍会注入 `PI_REWIND_DISABLED=1` 信号；源码只保证注入，实际是否禁用检查点取决于 `pi-rewind` 是否识别该变量。

修改白名单后，先等待所有排队和运行中的任务结束，再执行 `/reload`。新名单影响后续新建和 resume，不会冻结到旧 agent record；`/reload` 会取消排队和运行中的任务。该行为以 Pi 1.10.0 为基线，升级 Pi 后需核对内置扩展名称和 `--no-extensions`、`-e` 语义。

### 内置模型校准

模型校准已内置，主、子 Agent 默认都加载，无需写入 `[subagent].extensions` 白名单，也无需单独安装旧 `pi-model-calibrate` 包：主进程经 `package.json` `pi.extensions` 的 `./src/calibrate-extension.ts` 加载，子进程由执行器自动追加 `-e`。该入口只注册 `session_start` 与 `before_agent_start`，不注册 `Agent` 工具或 `/agents`、`/scoped-agents` 命令，无委派工具冲突。

校准文件位于 `<agentDir>/sharp-agents/calibrate/<编码后的 model.id>.toml`（只用 `model.id` 不含 provider，如 `k3.1-pro.toml`、`Foo` → `%46oo.toml`、`vendor/Model:A` → `vendor%2F%4Dodel%3A%41.toml`）。TOML 顶层仅允许可选 string 键 `common`（主子共有）、`main`（仅主 Agent）、`subagent`（仅子 Agent），推荐 `'''` 多行字面串（不可含 `'''`）。主注入 `common + main`、子注入 `common + subagent`（trim 后非空部分用 `\n\n` 拼接）写入 `model_calibrate` section；全空或文件不存在则删除该 section。主/子仅按 `PI_SHARP_AGENTS_SUBAGENT === "1"` 判别。

每次运行前重读文件，保存后下一次运行生效，免 `/reload`。TOML 语法错误、未知键或非 string 值会报错（UI notify 或 stderr）并删除 section、跳过本次校准，不中断运行。旧 `<agentDir>/model-calibrate/*.md` 不再读取。路径编码、开发模式加载与字段细节见 `references/configuration.md`；也可自动加载或显式执行 `/skill:sharp-write-model-calibrate` 管理校准文件。

### 子进程的 skill 与 context 文件

子进程不做 skill 隔离，也不隔离 context 文件：扩展传了 `--no-extensions` 和 `-e ...`，但没有传 `--no-skills` 或 `--no-context-files`；Pi 的 `--no-extensions` 只过滤扩展路径，不影响 skills 与 context 文件。

- skills：用户级 skills、包通过 `pi.skills` 声明的 skills（含 `-e` 包源附带的 skills），以及符合 Pi 项目信任规则的项目级 skills，仍按 Pi 规则加载。Pi 把 skill 名称、描述和路径放入系统提示，子代理有 `read` 工具时可按需读取 `SKILL.md`。`disable-model-invocation: false` 允许模型自动选择该 skill，`true` 只能由显式 `/skill:` 调用。
- context 文件：`AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 等按 Pi 规则从 agentDir 与 cwd 向上的祖先目录加载；context 加载不额外检查 `projectTrusted`（项目信任约束针对项目级 skills 等资源，不要把 context 加载写成仅限受信任项目）。
- 权限边界：skill 是指令引导而非权限沙箱，不授予也不收回工具权限。硬边界由 agent `tools` 和 `--exclude-tools`（5 个委派工具）决定；不希望子代理使用某工具时，在该 agent 的 `tools` 中限制，不要依赖 skill frontmatter `allowed-tools`。

## 软件开发服务 run_service

`run_service` 用于运行、查询、读取日志和停止当前项目的开发测试服务，例如 Web 前端、API 或本地依赖服务。它不是通用后台任务工具，不执行一次性脚本，也不代替 `Agent` 委派。主 Agent 和全部 subagent（含 `explore`、`documentalist`）都可调用；subagent 的请求转发到主会话，服务不归 subagent 所有。`reviewer`、`documentalist` 仅在任务确需时运行与当前任务直接相关的服务，仍遵守只读评审和文档文件边界，不得借此执行无关写操作。

启动前先读取项目根目录的 `.pi/run-services.toml`，再把 `command`、`cwd` 和实际需要的 `env`、`port` 传给 `start`。仓库中的 TOML 是最小示例，只声明 `command`/`cwd`，`env`/`port` 可按需补充；文件只供 Agent 阅读，runtime 不会自动加载。仅受信任项目可以启动，`cwd` 经 realpath 校验，不能逃逸项目根目录。子进程的 companion 入口由执行器自动 `-e` 加载，无需加入 `[subagent].extensions`。以下示例在最小定义上补充 `env`/`port`：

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

`status` 查询状态，`logs` 只读日志尾部（不实时、不持续推送 TUI），`stop` 请求停止，`list` 列出当前会话服务。同名活动服务的 launch spec 相同则幂等返回，不同则返回 `service_conflict`，不会自动替换或重启。

在交互式 TUI 中执行 `/serv` 打开服务 overlay。列表展示服务名、状态、PID、端口和时长，选中服务详情展示任务 ID 与 stdout/stderr 日志路径；窄屏会按宽度隐藏部分列或详情。使用 `↑↓` 选择、`r` 刷新、`l` 查看日志、`s` 停止、`q`/`Esc` 关闭；日志视图中 `Esc` 返回列表。overlay 和状态每秒刷新一次，subagent 的服务操作最多在 1 秒后反映。

原生 Pi TUI 底部通过标准 extension status 显示 `N serv`，`N` 只统计 `running` 服务，包括 `0 serv`。安装 `pi-statusline` 时，`run-services` 状态项显示在主状态行的 `rewind` 之后；未安装时仍显示在原生 Pi TUI。该显示不引入基于文件或环境变量的 provider 协议。

服务归主会话，subagent 完成、失败、超时或中止不影响服务。`quit`、`new`、`resume`、`fork`、`reload` 会自动 `stopAll`；其默认等待预算为 3000 ms，外层 `session_shutdown` 总预算为 4000 ms，两者并行而非累加。运行态位于 `.tmp/run-services/<sessionId>/<service>/<taskId>/`；`meta.json` 保存完整 `command` 数组、POSIX `processGroupId` 和可选 `error`，环境变量只保存 `envKeys`。工具失败时模型可见文本包含 `code` 和 `message`，`logs` 失败不会显示 `（无输出）`。Pi 崩溃或强杀不保证自动清理，必须核对 `meta.json` 与实际命令行后再手工终止。完整参数、错误码、清理边界及 Windows `taskkill`/POSIX `kill` 恢复步骤见 `references/run-services.md`。

## 命令与配置入口

| 命令                                 | 用途                                                                                                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/agents`                            | 在对话中添加一次性诊断，显示配置路径、agent 来源与启停状态、模型候选、scope、子进程扩展白名单、运行数量、schema 重发守卫计数 `schemaRejected` 与 `identicalResend`、持久 agent ID 和子会话位置；不是常驻面板 |
| `/serv`                              | 在交互式 TUI 中打开服务 overlay，查看状态、PID、端口、时长和日志路径，并刷新、查看日志或停止服务；原生底部同时显示 `N serv`                                                                                  |
| `/scoped-agents`                     | 在交互式 TUI 中编辑用户级 `scoped_agents.enabled`；单独保存只写磁盘，不取消任务，执行 `/reload` 后新名单才影响当前会话的新建与 resume                                                                        |
| `/scoped-models`                     | Pi 内置命令，交互调整当前模型 scope；扩展在生成候选和执行校验时使用该 scope                                                                                                                                  |
| `/reload`                            | 重新加载扩展、运行配置、模型池、标签文件 `model-tag.toml` 和子进程扩展白名单；会取消所有排队和运行中的任务，执行前必须等待这些任务结束                                                                       |
| `/skill:sharp-write-model-pool`      | 全量重建用户级模型池；不能在自动选路中代替用户触发                                                                                                                                                           |
| `/skill:sharp-write-model-calibrate` | 管理内置模型校准 TOML 三键（`common`/`main`/`subagent`）；该 skill 也允许模型自动加载，保存校准文件后下一次运行即生效、免 `/reload`                                                                          |
| `/skill:sharp-help`                  | 显式加载本帮助                                                                                                                                                                                               |

需要配置模型池时，统一调用 `/skill:sharp-write-model-pool`，从应用了 `config.toml` 的 `[model_pool]` 排除项后的完整运行时候选中全量重建；它不是增量追加命令。助手读取、严格校验并展示 `model-tag.toml` 的 `tags`，按模型简写、thinking、单个模型组合等级三列输入生成 `level`（如 `step-5 high M2`），不猜测等级，生成模型池时不写入 `tags`，排除配置本身也不写入 `model_pool.toml`。若现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty` 或旧 L 值，须先手动迁移并重新按组合定级（不自动换算），再执行全量重建。写盘成功后，先等待所有排队和运行中的任务结束，再执行 `/reload` 同步磁盘文件与当前运行时快照。单独修改 `model-tag.toml` 后只需 `/reload`，无需重建模型池；修改 `[model_pool]` 排除项后需重新全量重建模型池。

所有路径、运行配置字段、子进程扩展白名单、辅助文件、合并规则、自定义 agent Markdown 和 scope 细节见 `references/configuration.md`；需要回答这些内容时必须先读取该文件。恰好五个内置 agent_type 的默认定义，以及四个随包 skill 的调用方式见 `references/agents-and-skills.md`；需要回答这些内容时必须先读取该文件。
