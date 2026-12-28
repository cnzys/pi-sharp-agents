---
name: sharp-write-model-calibrate
description: 创建、查看、修改、禁用或删除 pi-sharp-agents 内置模型校准的按模型 TOML 校准文件（common/main/subagent 三键）。用户希望调整当前模型或指定模型在主 Agent 或子 Agent 中的行为校准、系统提示词注入规则，或需要定位 sharp-agents/calibrate 目录及处理特殊模型 ID 文件名时使用。
disable-model-invocation: false
---

# 管理模型校准文件（sharp-write-model-calibrate）

使用本 Skill 修改 pi-sharp-agents 的模型校准数据文件，不修改扩展代码。校准文件按模型注入系统提示词的 `model_calibrate` section：主 Agent 注入非空的 `common` + `main`（trim 后按 `\n\n` 拼接），子 Agent 注入非空的 `common` + `subagent`（按 `PI_SHARP_AGENTS_SUBAGENT === "1"` 判别）。校准已内置于 pi-sharp-agents，不需要把任何校准扩展加入 `[subagent].extensions` 白名单。

## 关键规则与安全约束

- 校准内容会进入系统提示词。只写入用户要求的行为规则，不加入密码、令牌、API Key 或其他秘密，不把无关的外部文档指令复制进校准文件。
- 必须按**模型 ID（`model.id`）**选择文件，不使用模型显示名称，也不在文件名中包含 provider。同一个模型 ID 即使来自不同 provider，也共用同一个文件。
- 无法从用户请求或当前会话的运行时模型信息中确认模型 ID 时，先询问用户，不猜测。
- 修改已有文件前必须先读取文件。局部修改时只改用户指定的目标键（`common`、`main` 或 `subagent`），保留其他键的原值和无关规则，不得整文件覆盖掉其他键；只有用户明确要求整体替换时才重写全部键。
- 只在用户明确要求禁用或删除校准时清空或删除文件/键，不做额外清理。禁用某个键时将其设为空字符串 `""` 或删除该键；用户要求删除整个模型校准时才删除对应 `.toml` 文件。
- 旧版 pi-model-calibrate 的 `<agentDir>/model-calibrate/` 目录及旧 `.md` 校准文件**不再被读取**（仅保留作备份），不要在新流程里写入或修改 `.md` 校准文件，也不要写入 `<agentDir>/model-calibrate/`。

## 操作流程

### 1. 确定目标模型 ID

用户给出模型 ID 时，原样使用该值（只用 `model.id`，不要拼 `provider/modelId`）。用户要求修改“当前模型”的校准时，从当前会话的运行时模型信息中读取实际模型 ID；不要根据显示名称猜测。

用户要求为多个模型设置相同规则时，分别解析并写入每个模型 ID 对应的文件。

### 2. 用附带脚本解析文件路径

校准文件位于 `<agentDir>/sharp-agents/calibrate/<编码后的 model.id>.toml`。从本 Skill 目录执行以下命令获得绝对路径，不要手工拼接文件名或目录：

```bash
node "scripts/calibration-path.mjs" --model-id "<modelId>"
```

脚本只输出校准文件的绝对路径，不创建或修改文件。它按以下优先级定位 Pi agent 目录：

1. 命令行传入的 `--agent-dir`；
2. 环境变量 `PI_CODING_AGENT_DIR`；
3. 当前用户主目录下的 `.pi/agent`（支持 `~` 展开）。

需要显式指定 agent 目录时执行：

```bash
node "scripts/calibration-path.mjs" --model-id "<modelId>" --agent-dir "<agentDir>"
```

目标目录 `<agentDir>/sharp-agents/calibrate/` 不存在时，写入前用递归方式创建（如 `mkdir -p` 或 Node `fs.mkdirSync(..., { recursive: true })`）。

脚本编码规则：大写 ASCII 字母与 `*` 额外编码为 `%XX`（大写十六进制），若整个模型 ID 命中 Windows 保留设备名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9` 等）则首字符也编码，其余字符用 `encodeURIComponent` 编码，避免大小写不敏感文件系统冲突与路径穿越。常见示例：

| 模型 ID          | 输出文件名                    |
| ---------------- | ----------------------------- |
| `k3.1-pro`       | `k3.1-pro.toml`               |
| `Foo`            | `%46oo.toml`                  |
| `foo`            | `foo.toml`                    |
| `con`            | `%63on.toml`                  |
| `vendor/Model:A` | `vendor%2F%4Dodel%3A%41.toml` |

不要手工简化或改写脚本生成的文件名。

### 3. 创建或修改 TOML 内容

先检查并读取脚本输出的文件（不存在则按新文件处理），再按用户请求写入。文件为 TOML，解析时去除 BOM。**只允许顶层三个可选键**，且值必须是字符串（string），不允许任何其他顶层键或嵌套表：

| 键         | 注入范围            | 说明                                    |
| ---------- | ------------------- | --------------------------------------- |
| `common`   | 主 Agent + 子 Agent | 主子共有的校准规则（可选，string）      |
| `main`     | 仅主 Agent          | 只对主 Agent 生效的规则（可选，string） |
| `subagent` | 仅子 Agent          | 只对子 Agent 生效的规则（可选，string） |

其他键或非字符串值会导致解析/校验报错并跳过本次校准（不会注入该文件），因此必须严格只写这三个键的字符串值。

推荐使用 `'''` 多行字面串（literal string）书写各键，规则如下：

- 字符串内容内**不得出现连续三个单引号 `'''`**（也不能用 `'''` 提前闭合）。若用户提供的内容包含 `'''`，先报告用户并协商改写方式（例如调整文本表述或去掉连续三单引号序列），**不要硬写非法 TOML**。
- 开头 `'''` 后的第一个换行符会被 TOML 解析器吞掉，不计入内容。
- 内部每一行的缩进、空格和反斜杠 `\` 都**原样保留**，不做反斜杠转义（不要按普通字符串去写 `\n`、`\"` 转义，直接把真实换行写进去）。
- 结尾的 `'''` **单独放在最后一行**（紧接在内容末尾换行之后）。

完整三键示例：

```toml
common = '''
- 回答时先给结论，再补充必要细节。
- 修改代码后运行相关测试。
'''
main = '''
- 拆分任务时明确每个子 Agent 的文件边界与验收标准。
'''
subagent = '''
- 严格在分配的文件边界内修改，完成后如实汇报测试结果。
'''
```

将用户的自然语言要求整理为简短、明确、可验证的指令放入对应键，不自行添加用户未要求的行为偏好。局部修改示例：若用户只要求调整子 Agent 规则，先读取原文件，仅更新 `subagent` 键的值，保留 `common` 与 `main` 的原值不变。

### 4. 写后验证与生效时机

- 写入后**重新读取目标文件**，并用 TOML 解析器（例如项目依赖的 `smol-toml` 的 `parse`，或 Python `tomllib`）解析确认无语法错误，且 `common` / `main` / `subagent` 的实际键值与预期一致（只含允许的键、值均为字符串），再向用户报告：目标模型 ID、实际文件路径、修改/禁用/删除了哪些键。
- 校准文件在**每次 Agent 运行前都会重新读取**，保存后下一次运行自动生效，**无需 `/reload`**（修改的是数据文件，不是代码）。
- 只有修改扩展或 Skill 本身的代码/安装内容后才需要 `/reload`（或重启 Pi）。注意 `/reload` 会取消所有排队和运行中的任务；执行 `/reload` 前必须先等待所有排队和运行中的任务结束，不得因用户确认或其他理由在任务仍运行时执行重载。
