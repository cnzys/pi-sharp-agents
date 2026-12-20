---
name: sharp-write-model-pool
description: 全量重建 pi-sharp-agents 的用户级模型池配置 model_pool.toml，从全部 Pi 运行时模型中应用 model-candidates.toml 的候选排除规则，把精确模型与思考强度配置为独立可路由组合，并明确任务难度和标志性能力；用户手动调用 /skill:sharp-write-model-pool 要求整理或写入模型池配置时使用。
disable-model-invocation: true
---

# 模型池配置助手

只能通过 `/skill:sharp-write-model-pool` 手动触发。目标是把用户确认的精确模型与思考强度组合按当前结构全量重建为 Pi sharp-agents 的模型池配置。文件位于当前 Pi agent 目录的 `sharp-agents/model_pool.toml`，不设置顶层 `version` 字段。

这是全量重建，不是增量更新：未列出的旧组合会在确认后删除。只写这个文件，不创建或修改 `model-candidates.toml`，也不修改 providers、凭证、scopedModels、scopedAgents、Kimi 配置或其他文件。用户只要求查看、讨论或草稿时不写入。

用户调用本 skill 时，默认目标就是重新配置模型池。不要通过 `ask_user_question` 或其他结构化问卷询问配置目的；候选展示、配置输入和草稿确认都使用普通回复。需要用户输入时，直接展示候选表格与输入格式，等待用户在下一条普通消息中提供完整目标组合。用户随调用已经提供完整目标组合时，直接进入校验，不重复索取。

## 输入格式

每行一个完整目标组合，字段用空格分隔，不使用 `|`：

```text
step-5 high L2
k3.1-pro high L2 图片识别
```

前三列依次是模型简写、单值思考强度和单值任务难度，第四列是可选的标志性能力列表。多个能力用逗号分隔，并统一术语，例如 `图片识别`。模型简写是从完整 `provider/modelId` 中仅去掉首个 `provider/` 前缀后得到的 modelId，例如 `stepfun-plan/step-5` 的简写是 `step-5`，`kimi-coding/k3.1-pro` 的简写是 `k3.1-pro`；modelId 内其余的斜杠、大小写、点和连字符都要保留。

输入必须覆盖拟保留的全部组合；不要根据旧文件自动补写用户未确认的难度或能力。输入不接受 modalities：每个组合的 `modalities` 自动使用 Pi 运行时报告的该模型完整输入模态，不按模型名称或用户能力描述猜测，也不超过运行时能力。

`signature_capabilities` 只填确有区分度的能力，例如“图片识别”；不要把信息检索、日志统计、翻译、代码审查等普通任务类型当作标志性能力，没有此类标记时使用 `[]`。它不是通用 strengths 的替代品。

## 执行流程

### 1. 定位与读取

通过 Pi 提供的 `getAgentDir()`、当前配置或 `PI_CODING_AGENT_DIR` 确认实际 agent-dir，不要假定默认路径。目标路径是 `<agent-dir>/sharp-agents/model_pool.toml`，候选排除文件是 `<agent-dir>/sharp-agents/model-candidates.toml`。在列出候选之前读取候选排除文件：

- 文件不存在表示没有排除项。
- 文件存在时，使用 TOML 解析器读取 `excluded_models` 和 `excluded_prefixes`。两个字段都必须是字符串数组；省略的字段按空数组处理。`excluded_models` 对完整 `provider/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider/modelId` 使用 `startsWith` 前缀匹配。
- 非法 TOML、字段类型错误或任何读取失败都必须明确报错并停止，不得写入 `model_pool.toml`，也不得用正则表达式猜测或修复排除规则。
- 这个文件只影响本 skill 的候选展示和输入接受范围。它不影响扩展运行时的 `buildModelCatalog`、`resolveModel` 或 resume，本 skill 也不得把它当作运行时模型启用名单。

读取现有 `model_pool.toml`、完整 Pi 运行时可用模型、`thinking_supported` 和输入模态。运行时模型必须来自当前会话注入的“Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）”，该目录对应 Pi `modelRegistry.getAvailable()` 的全部结果；不得使用 `ctx.scopedModels` 过滤，不得只列当前模型池配置已包含的组合。不要调用交互式 `/scoped-models`。

现有文件无法读取、不是合法 TOML、模型条目不符合当前结构，或运行时模型数据不足时，停止写入，明确说明需要先手动修正的问题。不得自动兼容或转换旧结构，也不得从无效条目继承难度或标志性能力。

### 2. 展示候选

先对完整运行时模型应用排除规则。一个模型只要被 `excluded_models` 或任一 `excluded_prefixes` 匹配，就不属于本 skill 的可选候选；同一模型同时命中多条规则时只计为一个被排除模型。通过普通回复向用户完整列出每个剩余候选的模型简写、完整 `provider/modelId`、Pi 支持的思考强度和输入模态，不得改用 scopedModels 与模型池配置的交集。报告运行时模型总数、应用排除后的可选数，以及两类排除规则命中结果的并集数量；不必逐项展开被排除模型。表格后直接展示上述输入格式，让用户自行回复完整目标组合，不调用 `ask_user_question`。

`scopedModels` 只影响实际委派，不影响这里展示或配置模型。本 skill 可以展示并接受 scope 外模型，但如果用户写入后仍未调整 scope，运行时会拒绝该模型的委派；由用户通过 `/scoped-models` 动态调整，本 skill 不调用该交互命令，也不修改 scopedModels。

用户点名被排除模型时，不得接受该输入或写入配置。说明它不在当前候选范围，要求用户先手动修改 `<agent-dir>/sharp-agents/model-candidates.toml`，再重新调用 `/skill:sharp-write-model-pool`；本 skill 不代为创建或修改排除文件，重新读取前仍按原范围拒绝。

收到用户的完整目标组合后，展示已读取的现有配置，再展示拟保留的组合、从旧配置删除的组合，以及每个组合的完整 `model`、`thinking`、`difficulty`、派生 `label`、模态和能力。通过普通回复向用户确认这份完整目标列表；确认前不备份、不写入。

### 3. 校验

逐项检查，任何失败都停止并说明具体组合与字段：

- 将输入的模型简写与应用排除规则后的候选 modelId 做精确匹配，再转换为完整 `provider/modelId`。简写必须唯一匹配一个候选；无匹配或匹配多个候选时都停止并说明具体输入，不得猜测或默认选择。仅存在于完整运行时目录但被排除的模型也不能接受。
- `thinking` 是单值，且属于该模型的 `thinking_supported`。不得假定 `off`、`xhigh` 或 `max` 一定支持。
- `difficulty` 单值只能是 `L0`、`L1`、`L2`、`L3`。`L0` 表示简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务；`L1` 是低风险、规则明确的工程任务；`L2` 需要较强推理、综合分析或架构判断；`L3` 是极高难度或风险。难度描述任务，不等于思考强度。
- 同一文件内规范化 `model + thinking` 必须唯一；同一基础模型可以有多个思考强度。`label` 全文件唯一。
- 派生规则：从完整 `model` 仅去掉首个 `provider/` 前缀，得到 modelId，再拼接 `-` 和 `thinking`。表键与 `label` 必须等于该派生值。禁止从表键反向拆分模型或强度。
- 不同 provider 若派生 label 冲突，明确报错，由用户调整目标组合；不得静默改名或覆盖。
- `modalities` 必须逐字段等于 Pi 运行时报告的该模型完整输入模态数组，不自行删减或扩充；`signature_capabilities` 必须是字符串数组，默认 `[]`。技术能力以 Pi 运行时为准，配置不能扩大运行时输入模态或强度上限。

### 4. 生成完整草稿

生成包含全部目标组合的完整 TOML，不设置顶层 `version` 字段，也不用片段拼装旧文件。字段说明：

| 字段 | 必填 | 要求 |
| --- | --- | --- |
| `model` | 是 | 完整 `provider/modelId` |
| `thinking` | 是 | 单值，Pi 支持 |
| `difficulty` | 是 | 单值 `L0`/`L1`/`L2`/`L3` |
| `label` | 是 | 与表键、派生 label 完全一致 |
| `signature_capabilities` | 否 | 字符串数组，默认 `[]`，如 `["图片识别"]` |
| `modalities` | 否 | 字符串数组；自动使用 Pi 运行时报告的该模型完整输入模态，不是可选用户输入 |

不得输出或沿用 `billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels`。不要联网查询参数量，不根据价格或规模推断难度，不编造能力、基准成绩或速度。

完整示例（假设 Pi 对两个组合所在模型均报告 `["text", "image"]`）：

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

展示完整草稿和与现有文件的差异，再次确认后才执行写入。

### 5. 备份与原子写入

1. 在目标目录创建带时间戳的备份，保存现有文件的原始字节；新文件则记录“原文件不存在”。
2. 将完整草稿写入同目录临时文件，刷新后关闭，再用原子重命名替换目标文件。不要直接截断原文件。
3. 重新读取目标文件并解析 TOML；失败时从备份原子恢复。原本不存在且写入失败时，删除本次创建的失败目标文件。
4. 逐字段语义比对：每个表键、`model`、`thinking`、`difficulty`、`label`、`modalities`、`signature_capabilities`、组合唯一性和 label 唯一性。其中 `modalities` 必须与当前 Pi 运行时报告的该模型完整输入模态完全一致。任何不一致都恢复备份并报告错误。
5. 仅在写后校验成功后告知用户执行 `/reload`，并说明磁盘保存不等于运行时已生效。

### 6. 失败处理

备份失败、临时文件写入失败、重命名失败、TOML 解析失败或语义比对失败时，不报告成功。尽力恢复备份并再次读取确认；无法恢复时明确报告目标路径、备份路径和需要用户手动处理的事项。不得改动其他配置来掩盖失败。
