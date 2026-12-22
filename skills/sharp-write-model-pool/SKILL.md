---
name: sharp-write-model-pool
description: 全量重建 pi-sharp-agents 的用户级模型池配置 model_pool.toml，从全部 Pi 运行时模型中应用 model-excluded.toml 的模型排除规则，读取、严格校验并展示 model-capabilities.toml 中按完整模型精确匹配的标志性能力，把模型与思考强度配置为独立可路由组合且不写入 signature_capabilities；用户手动调用 /skill:sharp-write-model-pool 要求整理或写入模型池配置时使用。
disable-model-invocation: true
---

# 模型池配置助手

只能通过 `/skill:sharp-write-model-pool` 手动触发。目标是把用户提交并通过全部校验的精确模型与思考强度组合按当前结构全量重建为 Pi sharp-agents 的模型池配置。文件位于当前 Pi agent 目录的 `sharp-agents/model_pool.toml`，不设置顶层 `version` 字段。

这是全量重建，不是增量更新：未列出的旧组合会在全量重建时删除。只写这个文件，不创建或修改 `model-excluded.toml`、`model-capabilities.toml`，也不修改 providers、凭证、scopedModels、scopedAgents、Kimi 配置或其他文件。用户只要求查看、讨论或草稿时不写入。

用户调用本 skill 时，默认目标就是重新配置模型池。不要通过 `ask_user_question` 或其他结构化问卷询问配置目的；候选展示和配置输入都使用普通回复。需要用户输入时，直接展示候选表格与输入格式，等待用户在下一条普通消息中提供完整目标组合。用户随调用已经提供完整目标组合时，直接进入校验，不重复索取。用户要求重新配置或写入模型池时，完整目标组合通过全部校验后直接生成并展示完整草稿，随后将完整 TOML 直接覆盖写入 `model_pool.toml`，不再向用户询问或等待二次确认。

## 输入格式

每行一个完整目标组合，字段用空格分隔，不使用 `|`：

```text
step-5 high L1,L2
k3.1-pro high L2
```

三列依次是模型简写、单值思考强度和逗号分隔的一个或多个任务难度，不接受第四列或手动能力列表。第三列使用 `L1,L2` 这样的形式，逗号两侧不加空格；写盘时转换为 TOML 数组，例如 `difficulty = ["L1", "L2"]`。TOML 旧标量写法 `difficulty = "L1"` 不再有效。模型简写是从完整 `provider/modelId` 中仅去掉首个 `provider/` 前缀后得到的 modelId，例如 `stepfun-plan/step-5` 的简写是 `step-5`，`kimi-coding/k3.1-pro` 的简写是 `k3.1-pro`；modelId 内其余的斜杠、大小写、点和连字符都要保留。

输入必须覆盖拟保留的全部组合；不要根据旧文件自动补写用户未提交的难度。每个组合的 `signature_capabilities` 只从 `model-capabilities.toml` 按完整 `provider/modelId` 精确读取，用于候选展示和扩展运行时的能力优先路由，不能由用户在目标组合中临时填写，也不能从旧 `model_pool.toml` 继承。它不写入 `model_pool.toml`。需要调整能力时，让用户先手动修改该文件；修改能力文件或模型池后都需要 `/reload` 才会生效，且 `/reload` 会取消所有排队和运行中的任务。

输入不接受 modalities：每个组合的 `modalities` 自动使用 Pi 运行时报告的该模型完整输入模态，不按模型名称或用户能力描述猜测，也不超过运行时能力。

能力文件中的 `signature_capabilities` 只记录确有区分度的能力，例如“图片识别”；不要把信息检索、日志统计、翻译、代码审查等普通任务类型当作标志性能力，没有此类标记时使用 `[]`。它不是通用 strengths 的替代品。

## 执行流程

### 1. 定位与读取

通过 Pi 提供的 `getAgentDir()`、当前配置或 `PI_CODING_AGENT_DIR` 确认实际 agent-dir，不要假定默认路径。目标路径是 `<agent-dir>/sharp-agents/model_pool.toml`，模型排除文件是 `<agent-dir>/sharp-agents/model-excluded.toml`，能力文件是 `<agent-dir>/sharp-agents/model-capabilities.toml`。本 skill 只读取 `model-excluded.toml`，不回退读取旧文件名。在列出候选之前读取模型排除文件：

- 文件不存在表示没有排除项。
- 文件存在时，使用 TOML 解析器读取 `excluded_models` 和 `excluded_prefixes`。两个字段都必须是字符串数组；省略的字段按空数组处理。`excluded_models` 对完整 `provider/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配。
- 非法 TOML、字段类型错误或任何读取失败都必须明确报错并停止，不得写入 `model_pool.toml`，也不得用正则表达式猜测或修复排除规则。
- 这个文件只影响本 skill 的候选展示和输入接受范围。它不影响扩展运行时的 `buildModelCatalog`、`resolveModel` 或 resume，本 skill 也不得把它当作运行时模型启用名单。

随后使用 TOML 解析器读取 `model-capabilities.toml`，并严格执行以下规则：

- 文件不存在时，所有模型的能力都按 `[]` 处理。文件存在时，顶层只能有 `models` 表；每个模型条目必须是表，必须包含 `signature_capabilities`，且不能含其他字段。省略整个文件、模型没有条目或条目数组为 `[]`，都表示该模型的运行时目录能力和本 skill 展示能力为 `[]`。
- 表键必须是完整 `provider/modelId`，只做大小写敏感的精确匹配。不得按模型简写、label、显示名称或 `model + thinking` 匹配，也不得把某个 thinking 条目当成独立键。同一模型的所有 thinking 组合继承同一个数组。
- `signature_capabilities` 必须是字符串数组；空数组合法。每个字符串必须非空、已经 trim，且不能含换行或 NUL。不得静默 trim、丢弃非法项、接受字符串代替数组，或用正则表达式猜测和修复内容。
- 非法 TOML、未知顶层字段、未知条目字段、非完整模型表键、字段类型错误、非法字符串或任何读取失败都必须明确报错并停止，不得写入 `model_pool.toml`。同样的非法内容也会使扩展运行时配置加载原子失败。
- 这个文件同时供本 skill 读取、严格校验和展示，也供扩展运行时直接读取并按完整 `provider/modelId` 派生内部 `signatureCapabilities`，继续用于委派目录和能力优先路由。全量重建时不得创建、改写或删除它。

读取现有 `model_pool.toml`、完整 Pi 运行时可用模型、`thinking_supported` 和输入模态。运行时模型必须来自当前会话注入的“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”，该目录对应 Pi `modelRegistry.getAvailable()` 的全部结果；不得使用 `ctx.scopedModels` 过滤，不得只列当前模型池配置已包含的组合。不要调用交互式 `/scoped-models`。

现有文件无法读取、不是合法 TOML、模型条目不符合当前结构，或运行时模型数据不足时，停止写入，明确说明需要先手动修正的问题。旧条目中的可选 `signature_capabilities` 仍须是合法字符串数组才能兼容解析，解析后完全忽略，不继承其值，也不把它当作当前结构的有效输出字段；它不得阻止全量重建，重建生成的条目会删除该字段。其他未知字段或结构错误仍须先手动修正，不得自动兼容或转换，也不得从无效条目继承难度。

### 2. 展示候选

先对完整运行时模型应用排除规则。一个模型只要被 `excluded_models` 或任一 `excluded_prefixes` 匹配，就不属于本 skill 的可选候选；同一模型同时命中多条规则时只计为一个被排除模型。通过普通回复完整列出应用排除规则后的每个运行时候选，逐项展示模型简写、完整 `provider/modelId`、Pi 支持的思考强度、输入模态和从 `model-capabilities.toml` 得到的 `signature_capabilities`。没有条目、文件不存在或数组为空时也必须显示 `[]`。表格标题或说明中必须写明能力来源为 `<agent-dir>/sharp-agents/model-capabilities.toml`，不得把能力写成 Pi 运行时报告字段；本 skill 只展示这些能力，不写入模型池。不得改用 scopedModels 与模型池配置的交集。报告运行时模型总数、应用排除后的可选数，以及两类排除规则命中结果的并集数量；不必逐项展开被排除模型。表格后直接展示上述三列输入格式，让用户自行回复完整目标组合，不调用 `ask_user_question`。

`scopedModels` 只影响实际委派，不影响这里展示或配置模型。本 skill 可以展示并接受 scope 外模型，但如果用户写入后仍未调整 scope，运行时会拒绝该模型的委派；由用户通过 `/scoped-models` 动态调整，本 skill 不调用该交互命令，也不修改 scopedModels。

用户点名被排除模型时，不得接受该输入或写入配置。说明它不在当前候选范围，要求用户先手动修改 `<agent-dir>/sharp-agents/model-excluded.toml`，再重新调用 `/skill:sharp-write-model-pool` 全量重建模型池，并在所有任务全部结束后执行 `/reload`（`/reload` 会取消所有排队和运行中的任务）；本 skill 不代为创建或修改排除文件，重新读取前仍按原范围拒绝。

收到用户的完整目标组合后，先完成第 3 节全部校验；任何失败都停止并让用户修正。全部校验通过后，展示已读取的现有配置；若旧条目含 `signature_capabilities`，标明它会被忽略并从重建结果中删除。再展示完整目标组合及相对旧配置的新增、保留和删除差异，逐项列出每个组合的完整 `model`、`thinking`、`difficulty`、派生 `label`、模态和能力。每项能力都必须标明来自 `model-capabilities.toml` 的精确模型条目，或说明因文件不存在、无对应条目或空数组而得到 `[]`，并说明能力不写入模型池。这些展示与第 4 节的完整 TOML 草稿均为执行过程中的信息展示，不构成等待确认的分支。

### 3. 校验

逐项检查，任何失败都停止并说明具体组合与字段：

- 输入必须恰好有三列。收到第四列、第三列中的非法格式或其他手动能力输入时停止，说明能力只能在 `model-capabilities.toml` 中维护；不得把额外文本解释成能力。
- 将输入的模型简写与应用排除规则后的候选 modelId 做精确匹配，再转换为完整 `provider/modelId`。简写必须唯一匹配一个候选；无匹配或匹配多个候选时都停止并说明具体输入，不得猜测或默认选择。仅存在于完整运行时目录但被排除的模型也不能接受。
- `thinking` 是单值，且属于该模型的 `thinking_supported`。不得假定 `off`、`xhigh` 或 `max` 一定支持。
- 第三列必须解析为非空难度数组。只接受精确大写 `L0`、`L1`、`L2`、`L3`，逗号两侧不加空格；拒绝空列、空元素、重复项、空白、大小写变体和未知等级；生成 TOML 时不得写为标量。`L0` 表示简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务；`L1` 是低风险、规则明确的工程任务；`L2` 需要较强推理、综合分析或架构判断；`L3` 是极高难度或风险。难度描述任务，不等于思考强度。
- 难度数组声明精确等级，不表示连续范围；`L0,L3` 只声明 `L0` 和 `L3`。保留用户输入顺序用于目录展示，但顺序不表示优先级，也不影响路由。
- 同一文件内规范化 `model + thinking` 必须唯一；同一基础模型可以有多个思考强度。`label` 全文件唯一。
- 派生规则：从完整 `model` 仅去掉首个 `provider/` 前缀，得到 modelId，再拼接 `-` 和 `thinking`。表键与 `label` 必须等于该派生值。禁止从表键反向拆分模型或强度。
- 不同 provider 若派生 label 冲突，明确报错，由用户调整目标组合；不得静默改名或覆盖。
- `modalities` 必须逐字段等于 Pi 运行时报告的该模型完整输入模态数组，不自行删减或扩充。技术能力以 Pi 运行时为准，配置不能扩大运行时输入模态或强度上限。
- 拟写入的每个模型池条目都不得包含 `signature_capabilities`。能力文件已经按完整 `provider/modelId` 读取并校验，同一模型的全部 thinking 组合展示同一数组；不得按 label、简写或 thinking 匹配，不得从用户输入或旧模型池补充能力。

### 4. 生成完整草稿

生成包含全部目标组合的完整 TOML，不设置顶层 `version` 字段，也不用片段拼装旧文件。字段说明：

| 字段 | 必填 | 要求 |
| --- | --- | --- |
| `model` | 是 | 完整 `provider/modelId` |
| `thinking` | 是 | 单值，Pi 支持 |
| `difficulty` | 是 | 非空字符串数组；元素只接受精确大写 `L0`/`L1`/`L2`/`L3`，拒绝空数组、重复项、空白和大小写变体；如 `["L1", "L2"]` |
| `label` | 是 | 与表键、派生 label 完全一致 |
| `modalities` | 否 | 字符串数组；自动使用 Pi 运行时报告的该模型完整输入模态，不是可选用户输入 |

生成条目只允许上表字段，不得输出 `signature_capabilities`。该能力由扩展运行时从 `model-capabilities.toml` 按完整 `provider/modelId` 派生，不保存在模型池中。

不得输出或沿用 `billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels`。不要联网查询参数量，不根据价格或规模推断难度，不编造能力、基准成绩或速度。

完整示例（假设 Pi 对该模型报告 `modalities = ["text", "image"]`；本 skill 只展示 `model-capabilities.toml` 中的能力，不写入模型池）：

```toml
[models."k3.1-pro-low"]
model = "kimi-coding/k3.1-pro"
thinking = "low"
difficulty = ["L1"]
label = "k3.1-pro-low"
modalities = ["text", "image"]

[models."k3.1-pro-high"]
model = "kimi-coding/k3.1-pro"
thinking = "high"
difficulty = ["L1", "L2"]
label = "k3.1-pro-high"
modalities = ["text", "image"]
```

生成并展示完整草稿和与现有文件的差异后，用户要求重新配置或写入时，直接进入第 5 节覆盖写入，不再询问或等待二次确认；这些展示不构成确认分支。用户只要求生成草稿时，到此停止，不写入。

### 5. 直接覆盖写入与写后校验

仅在完整目标组合通过全部校验且用户要求重新配置或写入时执行本节。按以下步骤直接执行，不设置二次确认步骤：

1. 将完整 TOML 草稿直接覆盖写入目标 `model_pool.toml`。不得创建备份（包括时间戳备份），不得创建任何临时文件，不得执行原子重命名。
2. 写入完成后重新读取目标文件，并使用 TOML 解析器解析完整内容；读取或解析失败时按第 6 节报告失败，不得报告成功。
3. 逐字段语义比对：每个表键、`model`、`thinking`、`difficulty`、`label`、`modalities`、组合唯一性和 label 唯一性，并确认每个模型池条目不含 `signature_capabilities`。不得把该字段与能力文件比对，因为它不属于重建输出。`difficulty` 必须比对整个数组的全部元素、个数和顺序，不得只检查首个元素；保留顺序仅用于目录展示，不表示优先级，也不影响路由。其中 `modalities` 必须与当前 Pi 运行时报告的该模型完整输入模态完全一致。任何不一致都按第 6 节报告失败，不得报告成功。
4. 仅在写后校验成功后，告知用户先等待所有排队和运行中的任务结束，再执行 `/reload`。明确说明磁盘保存不等于运行时已生效；修改 `model_pool.toml` 或 `model-capabilities.toml` 后都需要 `/reload`，且 `/reload` 会取消所有排队和运行中的任务。

### 6. 失败处理

直接覆盖写入、写后重新读取、TOML 解析或语义比对失败时，不报告成功。明确报告目标文件的完整实际路径、失败阶段和需要用户手动处理的事项，并根据已展示的完整草稿提示用户手动检查、修复或重写目标文件。失败后的目标文件可能保持原状、缺失、只含部分内容或包含未通过校验的新内容；根据实际重新读取结果报告，无法读取时明确说明状态未知。不得声称写入具有原子性、原文件仍然有效或能够恢复，也不得改动其他配置来掩盖失败。
