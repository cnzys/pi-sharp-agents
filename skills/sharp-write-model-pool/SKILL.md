---
name: sharp-write-model-pool
description: 全量重建 pi-sharp-agents 的用户级模型池配置 model_pool.toml，从全部 Pi 运行时模型中应用 config.toml 的 [model_pool] 模型排除配置，只读校验并展示 model-tag.toml 中按完整模型精确匹配的标签（tags），按单个模型组合等级生成 level 标量字段且不写入 tags；用户手动调用 /skill:sharp-write-model-pool 要求整理或写入模型池配置时使用。
disable-model-invocation: true
---

# 模型池配置助手

只能通过 `/skill:sharp-write-model-pool` 手动触发。目标是把用户提交并通过全部校验的精确模型与思考强度组合按当前结构全量重建为 Pi sharp-agents 的模型池配置。文件位于当前 Pi agent 目录的 `sharp-agents/model_pool.toml`，不设置顶层 `version` 字段。

这是全量重建，不是增量更新：未列出的旧组合会在全量重建时删除。只写这个文件，不创建或修改 `config.toml`、`model-tag.toml`，也不修改 providers、凭证、scopedModels、scopedAgents、Kimi 配置或其他文件。用户只要求查看、讨论或草稿时不写入。

用户调用本 skill 时，默认目标就是重新配置模型池。不要通过 `ask_user_question` 或其他结构化问卷询问配置目的；候选展示和配置输入都使用普通回复。需要用户输入时，直接展示候选表格与输入格式，等待用户在下一条普通消息中提供完整目标组合。用户随调用已经提供完整目标组合时，直接进入校验，不重复索取。用户要求重新配置或写入模型池时，完整目标组合通过全部校验后直接生成并展示完整草稿，随后将完整 TOML 直接覆盖写入 `model_pool.toml`，不再向用户询问或等待二次确认。

## 输入格式

每行一个完整目标组合，字段用空格分隔，不使用 `|`：

```text
step-5 high M2
k3.1-pro low M1
```

三列依次是模型简写、单值思考强度和单个模型组合等级，不接受第四列或手动标签列表。目标组合输入只接受模型简写、thinking、单个模型组合等级三列。第三列使用 `M2` 这样的单个模型组合等级，逗号分隔多值不再有效，写盘时转换为 `level = "M2"` 这样的 TOML 标量。旧字段 `max_supported_task_difficulty`、旧 `difficulty` 与旧 `L0`–`L3` 值不再有效。模型简写是从完整 `provider/modelId` 中仅去掉首个 `provider/` 前缀后得到的 modelId，例如 `stepfun-plan/step-5` 的简写是 `step-5`，`kimi-coding/k3.1-pro` 的简写是 `k3.1-pro`；modelId 内其余的斜杠、大小写、点和连字符都要保留。

输入必须覆盖拟保留的全部组合；不要根据旧文件自动补写用户未提交的模型组合等级。每个组合的标签只从 `model-tag.toml` 按完整 `provider/modelId` 精确读取，用于候选展示和扩展运行时的标签路由筛选，不能由用户在目标组合中临时填写，也不能从旧 `model_pool.toml` 继承。它不写入 `model_pool.toml`。需要调整标签时，让用户先手动修改该文件；仅修改 `model-tag.toml` 后 `/reload` 即可生效，无需重建模型池。修改 `config.toml` 的 `[model_pool]` 排除项会影响后续重建候选，需重新全量重建模型池后再 `/reload`。执行 `/reload` 前必须先等待所有排队和运行中的任务结束，因为 `/reload` 会取消这些任务。

输入不接受 modalities：每个组合的 `modalities` 自动使用 Pi 运行时报告的该模型完整输入模态，不按模型名称或用户标签描述猜测，也不超过运行时能力。

标签只记录确有区分度的标签（例如图片识别），不是普通任务类型清单；不要把信息检索、日志统计、翻译、代码审查等普通任务类型当作标签，没有此类标记时使用 `[]`。它不是通用 strengths 的替代品。

## 执行流程

### 1. 定位与读取

通过 Pi 提供的 `getAgentDir()`、当前配置或 `PI_CODING_AGENT_DIR` 确认实际 agent-dir，不要假定默认路径。目标路径是 `<agent-dir>/sharp-agents/model_pool.toml`，模型排除配置位于 `<agent-dir>/sharp-agents/config.toml` 的 `[model_pool]` 表，标签文件是 `<agent-dir>/sharp-agents/model-tag.toml`。本 skill 只读取 `config.toml`，不创建或修改它。在列出候选之前读取模型排除配置：

- `config.toml` 不存在、`[model_pool]` 表不存在或 `excluded_models`、`excluded_prefixes` 字段省略时，对应排除项按空数组 `[]` 处理。
- `config.toml` 存在时必须使用 TOML 解析器解析，禁止用正则表达式猜测或修复排除规则。两个字段都必须是字符串数组，每项非空、已 trim 且不含换行或 NUL。`excluded_models` 对完整 `provider/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配。
- 非法 TOML、`[model_pool]` 内未知字段、字段类型错误、非法值或任何读取失败都必须明确报错并停止，不写 `model_pool.toml`。字段类型错误或非法值也会使运行时 `loadConfiguration` 原子失败。
- 这些排除项只影响本 skill 的候选展示和输入接受范围。运行时不用排除项过滤候选：它们不影响扩展运行时的 `buildModelCatalog`、`resolveModel`、resume 或 scope，本 skill 也不得把它当作运行时模型启用名单。
- 独立旧排除文件已废弃，扩展和本 skill 都不读取它，也不回退读取任何旧排除文件名；用户应把排除项迁入 `config.toml` 的 `[model_pool]` 表后删除旧文件。

随后使用 TOML 解析器读取 `model-tag.toml`，并严格执行以下规则：

- 文件不存在时，所有模型的标签都按 `[]` 处理。文件存在时，顶层只能有 `models` 表；每个模型条目必须是表，必须包含 `tags`，且不能含其他字段。省略整个文件、模型没有条目或条目数组为 `[]`，都表示该模型的运行时目录标签和本 skill 展示标签为 `[]`。
- 表键必须是完整 `provider/modelId`，只做大小写敏感的精确匹配。不得按模型简写、label、显示名称或 `model + thinking` 匹配，也不得把某个 thinking 条目当成独立键。同一模型的所有 thinking 组合继承同一个数组。
- `tags` 必须是字符串数组；空数组合法。每个字符串必须非空、已经 trim，且不能含换行或 NUL。不得静默 trim、丢弃非法项、接受字符串代替数组，或用正则表达式猜测和修复内容。
- 非法 TOML、未知顶层字段、未知条目字段、非完整模型表键、字段类型错误、非法字符串或任何读取失败都必须明确报错并停止，不得写入 `model_pool.toml`。同样的非法内容也会使扩展运行时配置加载原子失败。
- 这个文件同时供本 skill 读取、严格校验和展示，也供扩展运行时直接读取并按完整 `provider/modelId` 派生内部 `tags`，继续用于委派目录和标签筛选路由。全量重建时不得创建、改写或删除它。

读取现有 `model_pool.toml`、完整 Pi 运行时可用模型、`thinking_supported` 和输入模态。运行时模型必须来自当前会话注入的“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”，该目录对应 Pi `modelRegistry.getAvailable()` 的全部结果；不得使用 `ctx.scopedModels` 过滤，不得只列当前模型池配置已包含的组合。不要调用交互式 `/scoped-models`。

现有文件无法读取、不是合法 TOML、模型条目不符合当前结构，或运行时模型数据不足时，停止写入，明确说明需要先手动修正的问题。现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty` 或旧 `L0`–`L3` 值时不符合当前结构，必须停止并提示用户先手动迁移，由用户按模型组合重新定级；不把旧上限自动换算成新的 `M` 等级，也不从无效旧条目继承。旧条目中出现 `tags` 或其他未知字段、结构错误同样须先手动修正，不得自动兼容或转换。

### 2. 展示候选

先对完整运行时模型应用排除规则。一个模型只要被 `excluded_models` 或任一 `excluded_prefixes` 匹配，就不属于本 skill 的可选候选；同一模型同时命中多条规则时只计为一个被排除模型。通过普通回复完整列出应用排除规则后的每个运行时候选，逐项展示模型简写、完整 `provider/modelId`、Pi 支持的思考强度、输入模态和从 `model-tag.toml` 得到的 `tags`。没有条目、文件不存在或数组为空时也必须显示 `[]`。表格标题或说明中必须写明标签来源为 `<agent-dir>/sharp-agents/model-tag.toml`，不得把标签写成 Pi 运行时报告字段；本 skill 只展示这些标签，不写入模型池（不写入 `model_pool.toml`）。不得改用 scopedModels 与模型池配置的交集。报告运行时模型总数、应用排除后的可选数，以及两类排除规则命中结果的并集数量；不必逐项展开被排除模型。表格后直接展示上述三列输入格式，让用户自行回复完整目标组合，不调用 `ask_user_question`。

`scopedModels` 只影响实际委派，不影响这里展示或配置模型。本 skill 可以展示并接受 scope 外模型，但如果用户写入后仍未调整 scope，运行时会拒绝该模型的委派；由用户通过 `/scoped-models` 动态调整，本 skill 不调用该交互命令，也不修改 scopedModels。

用户点名被排除模型时，不得接受该输入或写入配置。说明它不在当前候选范围，要求用户先手动修改 `<agent-dir>/sharp-agents/config.toml` 的 `[model_pool]` 表排除项，再重新调用 `/skill:sharp-write-model-pool` 全量重建模型池，并在所有任务全部结束后执行 `/reload`（`/reload` 会取消所有排队和运行中的任务）；本 skill 不代为创建或修改 `config.toml`，重新读取前仍按原范围拒绝。

收到用户的完整目标组合后，先完成第 3 节全部校验；任何失败都停止并让用户修正。全部校验通过后，展示已读取的现有配置；若现有文件含待迁移旧字段，只如实展示并提示先迁移。再展示完整目标组合及相对旧配置的新增、保留和删除差异，逐项列出每个组合的完整 `model`、`thinking`、`level`、派生 `label`、模态和标签。每项标签都必须标明来自 `model-tag.toml` 的精确模型条目，或说明因文件不存在、无对应条目或空数组而得到 `[]`，并说明标签不写入模型池。这些展示与第 4 节的完整 TOML 草稿均为执行过程中的信息展示，不构成等待确认的分支。

### 3. 校验

逐项检查，任何失败都停止并说明具体组合与字段：

- 输入必须恰好有三列。收到第四列、第三列中的逗号多值或非法格式，或其他手动标签输入时停止，说明标签只能在 `model-tag.toml` 中维护；不得把额外文本解释成标签。
- 将输入的模型简写与应用排除规则后的候选 modelId 做精确匹配，再转换为完整 `provider/modelId`。简写必须唯一匹配一个候选；无匹配或匹配多个候选时都停止并说明具体输入，不得猜测或默认选择。仅存在于完整运行时目录但被排除的模型也不能接受。
- `thinking` 是单值，且属于该模型的 `thinking_supported`。不得假定 `off`、`xhigh` 或 `max` 一定支持。
- 第三列必须解析为单个模型组合等级，只接受 `M0`、`M1`、`M2`、`M3` 之一，拒绝逗号、多值、空列、空白、小写和旧 `L0`–`L3` 值；生成 TOML 时写为标量。`M0` 是几乎无思考能力的小模型；`M1` 有一定思考但参数量不大，长任务执行有所欠缺；`M2` 是主流中高档，bench 表现不错，长任务优于 `M1`，可胜任大多数困难任务，是模型池绝对主力；`M3` 是旗舰顶级，因资费或额度限制一般不轻易使用，用于拔高能力上限。模型等级只能由用户输入，不得根据价格、参数量或 bench 表现自行猜测或编造；模型等级不是 thinking 强度，也不是任务难度 T0..T3。
- `level` 固定描述单个 `model + thinking` 组合的模型组合等级，不随标签或任务类型变化；同一基础模型的不同 `thinking` 组合可以配置不同的 `level`。
- 同一文件内规范化 `model + thinking` 必须唯一；同一基础模型可以有多个思考强度。`label` 全文件唯一。
- 派生规则：从完整 `model` 仅去掉首个 `provider/` 前缀，得到 modelId，再拼接 `-` 和 `thinking`。表键与 `label` 必须等于该派生值。禁止从表键反向拆分模型或强度。
- 不同 provider 若派生 label 冲突，明确报错，由用户调整目标组合；不得静默改名或覆盖。
- `modalities` 必须逐字段等于 Pi 运行时报告的该模型完整输入模态数组，不自行删减或扩充。技术能力以 Pi 运行时为准，配置不能扩大运行时输入模态或强度上限。
- 拟写入的每个模型池条目都不得包含 `tags`。标签已经从 `model-tag.toml` 按完整 `provider/modelId` 读取并校验，同一模型的全部 thinking 组合展示同一数组；不得按 label、简写或 thinking 匹配，不得从用户输入或旧模型池补充标签。

### 4. 生成完整草稿

生成包含全部目标组合的完整 TOML，不设置顶层 `version` 字段，也不用片段拼装旧文件。字段说明：

| 字段         | 必填 | 要求                                                                                              |
| ------------ | ---- | ------------------------------------------------------------------------------------------------- |
| `model`      | 是   | 完整 `provider/modelId`                                                                           |
| `thinking`   | 是   | 单值，Pi 支持                                                                                     |
| `level`      | 是   | 单值字符串；只接受精确大写 `M0`/`M1`/`M2`/`M3` 之一，表示该 `model + thinking` 组合的模型组合等级 |
| `label`      | 是   | 与表键、派生 label 完全一致                                                                       |
| `modalities` | 否   | 字符串数组；自动使用 Pi 运行时报告的该模型完整输入模态，不是可选用户输入                          |

生成条目只允许上表五个字段，不得输出 `tags`；每个模型池条目均不包含 `tags` 或其他额外字段。标签由扩展运行时从 `model-tag.toml` 按完整 `provider/modelId` 派生，不保存在模型池中。

不得输出或沿用 `billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels`、`max_supported_task_difficulty`、`difficulty`。不要联网查询参数量，不得根据价格、参数量或 bench 表现自行猜测或编造模型等级，模型等级只能由用户输入；不编造能力、基准成绩或速度。

完整示例（假设 Pi 对该模型报告 `modalities = ["text", "image"]`；本 skill 只展示 `model-tag.toml` 中的标签，不写入模型池）：

```toml
[models."k3.1-pro-low"]
model = "kimi-coding/k3.1-pro"
thinking = "low"
level = "M1"
label = "k3.1-pro-low"
modalities = ["text", "image"]

[models."k3.1-pro-high"]
model = "kimi-coding/k3.1-pro"
thinking = "high"
level = "M2"
label = "k3.1-pro-high"
modalities = ["text", "image"]
```

生成并展示完整草稿和与现有文件的差异后，用户要求重新配置或写入时，直接进入第 5 节覆盖写入，不再询问或等待二次确认；这些展示不构成确认分支。用户只要求生成草稿时，到此停止，不写入。

### 5. 直接覆盖写入与写后校验

仅在完整目标组合通过全部校验且用户要求重新配置或写入时执行本节。按以下步骤直接执行，不设置二次确认步骤：

1. 将完整 TOML 草稿直接覆盖写入目标 `model_pool.toml`。不得创建备份（包括时间戳备份），不得创建任何临时文件，不得执行原子重命名。
2. 写入完成后重新读取目标文件，并使用 TOML 解析器解析完整内容；读取或解析失败时按第 6 节报告失败，不得报告成功。
3. 逐字段语义比对：每个表键、`model`、`thinking`、`level`、`label`、`modalities`、组合唯一性和 label 唯一性，并确认每个模型池条目不含 `tags` 或其他额外字段。`level` 是单值字符串，必须精确相等；`modalities` 必须与当前 Pi 运行时报告的该模型完整输入模态完全一致。任何不一致都按第 6 节报告失败，不得报告成功。
4. 仅在写后校验成功后，告知用户先等待所有排队和运行中的任务结束，再执行 `/reload`。明确说明磁盘保存不等于运行时已生效；修改 `model_pool.toml` 后需要 `/reload`（仅修改 `model-tag.toml` 后同样只需 `/reload`，无需重建模型池），且 `/reload` 会取消所有排队和运行中的任务。

### 6. 失败处理

直接覆盖写入、写后重新读取、TOML 解析或语义比对失败时，不报告成功。明确报告目标文件的完整实际路径、失败阶段和需要用户手动处理的事项，并根据已展示的完整草稿提示用户手动检查、修复或重写目标文件。失败后的目标文件可能保持原状、缺失、只含部分内容或包含未通过校验的新内容；根据实际重新读取结果报告，无法读取时明确说明状态未知。不得声称写入具有原子性、原文件仍然有效或能够恢复，也不得改动其他配置来掩盖失败。
