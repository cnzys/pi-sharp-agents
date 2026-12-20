---
name: sharp-write-model-info
description: 全量重建 pi-sharp-agents 的用户级 model_info.toml，把模型与思考强度配置为独立可路由组合，并明确任务难度和标志性能力；用户手动调用 /skill:sharp-write-model-info 要求整理、迁移或写入该配置时使用。
disable-model-invocation: true
---

# 模型与思考强度配置助手

只能通过 `/skill:sharp-write-model-info` 手动触发。目标是把用户确认的精确模型与思考强度组合全量重建为 Pi sharp-agents 的 `version = 2` 配置。文件位于当前 Pi agent 目录的 `sharp-agents/model_info.toml`。

这是全量重建，不是增量更新：未列出的旧组合会在确认后删除。只写这个文件，不修改 providers、凭证、scopedModels、scopedAgents、Kimi 配置或其他文件。用户只要求查看、讨论或草稿时不写入。

## 输入格式

每行一个完整目标组合，字段用 `|` 分隔：

```text
kimi-coding/k3.1-pro | low | L1 |
kimi-coding/k3.1-pro | high | L2 | 图片识别
```

依次是完整 `provider/modelId`、单值思考强度、单值任务难度、可选的标志性能力列表。多个能力用逗号分隔，并统一术语，例如 `图片识别`。输入必须覆盖拟保留的全部组合；不要根据旧文件自动补写用户未确认的难度或能力。输入不接受 modalities：每个组合的 `modalities` 自动使用 Pi 运行时报告的该模型完整输入模态，不按模型名称或用户能力描述猜测，也不超过运行时能力。

`signature_capabilities` 只填确有区分度的能力，例如“图片识别”；不要把信息检索、日志统计、翻译、代码审查等普通任务类型当作标志性能力，没有此类标记时使用 `[]`。它不是通用 strengths 的替代品。

## 执行流程

### 1. 定位与读取

通过 Pi 提供的 `getAgentDir()`、当前配置或 `PI_CODING_AGENT_DIR` 确认实际 agent-dir，不要假定默认路径。目标路径是 `<agent-dir>/sharp-agents/model_info.toml`。读取现有文件、Pi 运行时可用模型、`thinking_supported` 和输入模态；使用当前会话注入的 scoped models 信息，不调用交互式 `/scoped-models`。

若现有文件是 v1 或含已删除字段，将它明确标记为待迁移的旧配置。旧文件只用于展示将被替换的组合，以及核对旧模型和旧思考强度；不得自动继承或猜测难度和标志性能力。用户已经提供完整的 v2 目标组合时，可以继续生成全新草稿并执行后续确认流程，不能因为来源文件是 v1 就阻止迁移。现有文件不是合法 TOML、无法读取，或运行时模型信息不足时，停止写入。

### 2. 展示候选

写入前展示运行时模型与已读取的现有配置，再展示拟保留的组合、从旧配置删除的组合，以及每个组合的完整 `model`、`thinking`、`difficulty`、派生 `label`、模态和能力。向用户确认这份完整目标列表；确认前不备份、不写入。

### 3. 校验

逐项检查，任何失败都停止并说明具体组合与字段：

- `model` 必须是 Pi 运行时存在的精确 `provider/modelId`，保留大小写、点、连字符和 modelId 内的斜杠。
- `thinking` 是单值，且属于该模型的 `thinking_supported`。不得假定 `off`、`xhigh` 或 `max` 一定支持。
- `difficulty` 单值只能是 `L0`、`L1`、`L2`、`L3`。`L0` 表示简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务；`L1` 是低风险、规则明确的工程任务；`L2` 需要较强推理、综合分析或架构判断；`L3` 是极高难度或风险。难度描述任务，不等于思考强度。
- 同一文件内规范化 `model + thinking` 必须唯一；同一基础模型可以有多个思考强度。`label` 全文件唯一。
- 派生规则：从完整 `model` 仅去掉首个 `provider/` 前缀，得到 modelId，再拼接 `-` 和 `thinking`。表键与 `label` 必须等于该派生值。禁止从表键反向拆分模型或强度。
- 不同 provider 若派生 label 冲突，明确报错，由用户调整目标组合；不得静默改名或覆盖。
- `modalities` 必须逐字段等于 Pi 运行时报告的该模型完整输入模态数组，不自行删减或扩充；`signature_capabilities` 必须是字符串数组，默认 `[]`。技术能力以 Pi 运行时为准，配置不能扩大运行时输入模态或强度上限。

### 4. 生成完整草稿

生成包含 `version = 2` 和全部目标组合的完整 TOML，不用片段拼装旧文件。字段说明：

| 字段 | 必填 | 要求 |
| --- | --- | --- |
| `version` | 是 | 整数 `2` |
| `model` | 是 | 完整 `provider/modelId` |
| `thinking` | 是 | 单值，Pi 支持 |
| `difficulty` | 是 | 单值 `L0`/`L1`/`L2`/`L3` |
| `label` | 是 | 与表键、派生 label 完全一致 |
| `signature_capabilities` | 否 | 字符串数组，默认 `[]`，如 `["图片识别"]` |
| `modalities` | 否 | 字符串数组；自动使用 Pi 运行时报告的该模型完整输入模态，不是可选用户输入 |

不得输出或沿用 `billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels`。不要联网查询参数量，不根据价格或规模推断难度，不编造能力、基准成绩或速度。

完整示例（假设 Pi 对两个组合所在模型均报告 `["text", "image"]`）：

```toml
version = 2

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
4. 逐字段语义比对：版本、每个表键、`model`、`thinking`、`difficulty`、`label`、`modalities`、`signature_capabilities`、组合唯一性和 label 唯一性。其中 `modalities` 必须与当前 Pi 运行时报告的该模型完整输入模态完全一致。任何不一致都恢复备份并报告错误。
5. 仅在写后校验成功后告知用户执行 `/reload`，并说明磁盘保存不等于运行时已生效。

### 6. 失败处理

备份失败、临时文件写入失败、重命名失败、TOML 解析失败或语义比对失败时，不报告成功。尽力恢复备份并再次读取确认；无法恢复时明确报告目标路径、备份路径和需要用户手动处理的事项。不得改动其他配置来掩盖失败。
