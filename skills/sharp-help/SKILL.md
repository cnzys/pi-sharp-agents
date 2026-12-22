---
name: sharp-help
description: 提供 pi-sharp-agents 的当前用户帮助，解释 Agent 委派、模型与 agent 选路、resume、配置文件、子进程扩展白名单、内置 agent、随包 skill 和斜杠命令；用户询问如何使用、配置、排查或恢复 pi-sharp-agents 时使用。
disable-model-invocation: false
---

# pi-sharp-agents 使用帮助

本 skill 面向 pi-sharp-agents 用户，说明当前扩展的使用方法。Pi 会在问题匹配时自动加载它，也可以显式调用：

```text
/skill:sharp-help
/skill:sharp-help 如何配置项目级模型池？
```

回答配置路径、字段、合并规则、scope 或自定义 agent 文件的问题前，先阅读 `references/configuration.md`。回答内置 agent 默认职责、默认工具或随包 skill 的问题前，先阅读 `references/agents-and-skills.md`。问题同时涉及两类内容时，阅读对应的两份文件。

## 委派由谁决策、由谁执行

主 Agent 负责理解需求、拆分独立任务并选择路由。它根据扩展注入的“当前启用的 Agent”“当前可用模型（委派候选）”目录和 routing 规则，为每个新建任务明确选择 `mode: "create"`，并明确：

- 精确的 `agent_type`；
- 完整的 `provider/modelId`；
- 单值 `thinking`；
- 与用户语言一致的任务标题 `label`；
- 自包含的任务说明 `prompt`。

`Agent` 工具负责校验这些参数、执行子进程并返回结果。扩展不会根据任务内容自动分类后更换模型，不会省略显式路由参数，也不会在失败后自动替换模型、重试或升级难度。

修改任务默认按 `explore` → Worker → `reviewer` → 主 Agent 交付执行报告执行：先由 `explore` 只读分析需求与项目现状并设计执行方案；遇到不明确问题时，`explore` 返回问题清单请求“替我询问用户”，主 Agent 代 Explore 向用户询问后 resume 原 `explore`（可反复多轮，直到形成明确的最终执行方案），主 Agent 不亲自制定方案替代 `explore`。“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是 `agent_type`：调用时仍填写精确的 `coder`、`documentalist` 等类型，并尽可能拆成职责与文件边界清晰、无共享可变状态和同批冲突的独立小任务并行执行（不为拆分而拆分，有依赖则分批串行）。Worker 自检后首次新建 `reviewer` 时，必须在 prompt 中完整附上 Explore 最终方案、改动范围与验证结果；审核不通过时按归属 resume 原 Worker 修复、再 resume 原 `reviewer` 复审，Reviewer 明确审核通过后才由主 Agent 向你交付任务执行报告。

纯读取、检索、解释、日志统计和只读调研只进行只读委派并由主 Agent 汇总回答，不创建 Worker，也不追加 `reviewer`；`explore` 对纯事实检索直接返回事实，不强行出方案或追问。外部资料调研不能交给没有外部工具的 `explore`，应选择具备相应工具的专业类型。文档撰写、修改、重构和审校交给 `documentalist`，源代码、测试和运行配置交给 `coder`，没有更合适的专业类型时才使用 `generalist`。子 agent 不得继续委派。

同一轮已经确定且彼此独立的 create/resume 任务，应尽可能收集到同一个 `subagent_arr`，只调用一次 `Agent`，让界面把该批任务显示为一棵多节点树。存在结果依赖、需要串行返工或需要对同一 agent 连续 resume 时，必须按依赖顺序分次调用，不能为了合并而并行。

## 新建委派的模型候选

合并后的 `model_pool.toml` 含任何有效配置条目时，新建候选必须同时满足三个条件：

1. 基础模型位于 Pi 当前运行时可用列表；
2. 基础模型被当前 `scopedModels` 允许；
3. 精确的 `model + thinking` 已配置，且 Pi 运行时支持该 thinking。

空 scope 表示不限制基础模型。非空 scope 也只限制基础模型，scope 条目附带的 `thinkingLevel` 不是委派的 thinking 白名单。只要模型池含配置条目，即使其中暂时没有可执行候选，也不会启用主 Agent 回退。

合并后的模型池确实为空时，才可能使用主 Agent 回退。唯一候选是当前主 Agent 的精确 `ctx.model + ctx.thinkingLevel`，并且该模型仍须运行时可用、位于 scope 内、支持该强度。目录以 `source=main-agent-fallback` 标记它；它没有配置的 `difficulty`，也没有从能力文件派生的 `signatureCapabilities`，不能改用主 Agent 的其他强度。

扩展另注入“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”。该目录不受 scope 和模型池限制，只用于配置候选展示，不是可执行委派目录。

## 难度、标志性能力与硬限制

模型池中的 `difficulty` 必须写为非空字符串数组，例如 `difficulty = ["L1", "L2"]`；旧标量写法 `difficulty = "L1"` 不再有效。数组元素只接受精确大写 `L0`、`L1`、`L2`、`L3`，不允许空数组、重复项、空白或大小写变体。`difficulty` 描述任务，不描述模型规模，也不等于 thinking：

| 值 | 含义 |
| --- | --- |
| `L0` | 简单信息检索、日志筛选与统计、文本翻译等不太依赖思考能力的任务 |
| `L1` | 风险低、规则明确或实现路径清晰的工程任务 |
| `L2` | 需要较强推理、综合分析或架构判断的任务 |
| `L3` | 极高难度或极高风险的任务 |

`difficulty` 数组声明组合可承接的精确任务难度，不表示连续范围；例如 `["L0", "L3"]` 只声明 `L0` 和 `L3`。目录按配置顺序展示为 `difficulty=L1,L2`，单元素展示为 `difficulty=L1`；数组顺序不表示优先级，也不影响路由。

普通路由先选择难度数组包含任务难度的组合；没有完全匹配时，可从声明了更高难度的组合兜底，并优先最接近任务难度的更高等级。只声明更低难度的组合不能承接更高难度任务。

目录中的 `signature_capabilities` 来自用户级 `<agent-dir>/sharp-agents/model-capabilities.toml`。扩展按完整 `provider/modelId` 精确派生内部 `signatureCapabilities`，同一模型的所有 thinking 组合继承同一个数组；旧 `model_pool.toml` 中的 `signature_capabilities` 字符串数组暂时兼容解析但完全忽略，配置助手全量重建时会删除它。能力文件非法会使运行时配置加载原子失败。

`signature_capabilities` 只记录图片识别等确有区分度的标记，不是普通任务类型清单。任务需要某项标志性能力时，先筛选能覆盖该需求的组合。声明更高难度的组合可以下沉承接低难度任务，例如 `difficulty=L2,L3` 且有“图片识别”的组合可以承接 `L0` 图片任务；只含较低难度的组合不能凭标记承接高难度任务。

目录中的 `modalities` 是模型池配置与 Pi 运行时输入模态的交集，`thinking_supported` 是运行时支持范围。能力和难度选路不能绕过 scope、模态、thinking 支持、精确配置或 agent 启用状态等硬限制。

修改 `model-capabilities.toml` 或 `model_pool.toml` 后，先等待所有排队和运行中的任务结束，再执行 `/reload`；重载会取消这些任务。能力文件由用户手动维护，配置助手只读取、严格校验和展示，不创建、改写或删除它。

## 新建与 resume

`subagent_arr` 是必填调用参数，每一项可以是新建任务，也可以是 resume 任务。每项必须显式提供 `mode`，严格取 `"create"` 或 `"resume"`；字段名是 `mode`，不是 `running_mode`。运行时先检查 `mode` 存在且非空，再严格检查允许值，不根据 `resume` 是否存在推断模式，不 trim，也不忽略大小写；缺失、空或非法 `mode` 都会被拒绝。数组可以包含一个任务，也可以包含多个相互独立的任务；支持纯新建、纯 resume 或混合数组，同批任务保持原始顺序并共享一次批次执行，同一数组内的任务标题必须唯一。没有真实现存 `agent_id` 时必须使用完整 create。严禁虚构 ID，或使用空串、`none`、`create`、`__create__`、`__new__` 等占位值。

两种模式的完整形状为：

- create：`{mode:"create",label,agent_type,prompt,model,thinking}`。
- resume：`{mode:"resume",label,resume,prompt}`。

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

`label` 是本次运行的任务短标题，不是模型池的派生组合 label；`prompt` 是本轮完整、自包含的指令。create 的 `agent_type`、`model`、`thinking` 分别指定精确启用类型、精确 `provider/modelId` 和受支持的思考强度。resume 的 `resume` 必须由此前可见的成功运行返回真实 `agent_id`，并沿用历史 agent 配置，不重新指定 `agent_type`、`model` 或 `thinking`。并行任务不得修改相同文件、共享可变状态或依赖彼此结果。同批合法任务一次执行并返回同一个结果数组，结果顺序与任务数组一致，界面在该 `Agent` 工具调用内显示一棵多节点树。

`mode` 合法后，其余允许字段中的精确空串 `""` 仍沿用兼容语义，视为未提供；`mode` 本身除外，空串会被拒绝。纯空白不归一化，其余字段沿用现有校验。按所选模式校验必填字段；create 缺字段时，错误提示给出包含 `mode` 的完整新建形状，按提示补齐字段。非空但未知或不可见的 `resume` ID 返回 `unknown_resume`，绝不自动新建；应改为使用真实 ID 续跑，或提交完整 create。

resume 必须提供根据本轮任务重新生成的 `label`，并沿用创建时的 agent 定义快照、工具、模型和 thinking。`label` 使用用户语言，高度概括本轮任务，不得复用旧标题；`prompt` 仍是本轮完整指令。resume 只返回本轮新增结果，并把新标题保存到本轮 `AgentRun.label`；`AgentRecord.label` 仍保留创建时的原始标题，已有历史 run 的 label 不改写。恢复只依赖 `agent_id` 查找会话，`label` 不参与会话查找；跨父会话 fork/clone 后的 resume 同样必须提供本轮新标题。

同一批次中，不同 agent 的 resume 可以并行；同一 agent 的多轮 resume 必须串行，不能为了合并同时提交。

resume 忽略模型池条目和空池回退，但重新检查当前运行时模型可用性、scope、原 thinking 支持、agent 启用状态、当前扩展白名单、工作目录、项目信任和项目 agent 确认。扩展白名单不冻结到旧 agent record；后续修改模型池不会单独阻止 resume，也不会改写旧快照，但删除扩展后可能因原 provider 或工具不可用而失败。配置整体损坏、快照缺失或原 agent 被禁用仍会失败。

## 子进程扩展白名单

白名单只配置在用户级 `getAgentDir()/sharp-agents/config.toml` 的 `[subagent].extensions`，可省略，默认 `[]`；扩展不新增 `settings.toml`。项目级 `.pi/sharp-agents/config.toml` 只要出现 `[subagent]` 表，即使为空也会报错，避免项目扩大子进程扩展权限。

默认禁用第三方和自动发现的扩展，但 Pi 1.10.0 的 `builtin:llama.cpp`、`builtin:codemode`、`builtin:tool-search`、`builtin:mcp` 始终自动加载，无需写入白名单。子进程先传 `--no-extensions`，再显式用 `-e` 加载这些内置扩展和白名单项。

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

白名单项支持 `npm:包源`、`git:仓库源`、`https://` 源和本地路径，不支持 `builtin:` 条目；`builtin:` 会被拒绝。字符串必须已 trim，解析时去重；空值、首尾空白、换行或 NUL 会使配置校验失败。相对路径以 `config.toml` 所在目录为 base，`~` 路径扩展到用户 home。

未配置时，自定义 provider、`model-calibrate`、`pi-rewind` 等第三方扩展不会加载；模型、provider 或工具依赖扩展时必须显式加入白名单。内置 MCP 仍保留，但 `mcp__*` 子代理工具排除规则不变。`pi-rewind` 即使加入白名单，子进程仍会注入 `PI_REWIND_DISABLED=1` 信号；源码只保证注入，实际是否禁用检查点取决于 `pi-rewind` 是否识别该变量。

修改白名单后，先等待所有排队和运行中的任务结束，再执行 `/reload`。新名单影响后续新建和 resume，不会冻结到旧 agent record；`/reload` 会取消排队和运行中的任务。该行为以 Pi 1.10.0 为基线，升级 Pi 后需核对内置扩展名称和 `--no-extensions`、`-e` 语义。

## 命令与配置入口

| 命令 | 用途 |
| --- | --- |
| `/agents` | 在对话中添加一次性诊断，显示配置路径、agent 来源与启停状态、模型候选、scope、子进程扩展白名单、运行数量、持久 agent ID 和子会话位置；不是常驻面板 |
| `/scoped-agents` | 在交互式 TUI 中编辑用户级 `scoped_agents.enabled`；单独保存只写磁盘，不取消任务，执行 `/reload` 后新名单才影响当前会话的新建与 resume |
| `/scoped-models` | Pi 内置命令，交互调整当前模型 scope；扩展在生成候选和执行校验时使用该 scope |
| `/reload` | 重新加载扩展、运行配置、模型池、能力文件和子进程扩展白名单；会取消所有排队和运行中的任务，执行前必须等待这些任务结束 |
| `/skill:sharp-write-model-pool` | 全量重建用户级模型池；不能在自动选路中代替用户触发 |
| `/skill:sharp-help` | 显式加载本帮助 |

需要配置模型池时，统一调用 `/skill:sharp-write-model-pool`，从完整运行时候选中全量重建；它不是增量追加命令。助手读取、严格校验并展示 `model-capabilities.toml`，但生成模型池时不写入 `signature_capabilities`。写盘成功后，先等待所有排队和运行中的任务结束，再执行 `/reload` 同步磁盘文件与当前运行时快照。单独修改能力文件后也需要 `/reload`，无需重建模型池。

所有路径、运行配置字段、子进程扩展白名单、辅助文件、合并规则、自定义 agent Markdown 和 scope 细节见 `references/configuration.md`；需要回答这些内容时必须先读取该文件。恰好五个内置 agent_type 的默认定义，以及三个随包 skill 的调用方式见 `references/agents-and-skills.md`；需要回答这些内容时必须先读取该文件。
