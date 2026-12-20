# pi-sharp-agents

pi-sharp-agents 是一个 Pi 扩展。它让主模型通过 `Agent` 工具委派独立子任务，并在每次调用中显式选择 agent 类型、精确的 `provider/modelId` 和推理强度。扩展负责校验配置、执行子进程、持久化会话和回收结果，不会静默更换模型或自动升级任务难度。

## 功能

- 支持单个委派，以及一次调用提交多个相互独立的任务并行执行。
- 禁止 subagent 继续委派：子进程代码会排除委派工具，系统提示明确禁止，`Agent` 工具执行层也会拒绝嵌套调用。该限制不是操作系统沙箱，无法阻止拥有 shell 的 agent 主动启动独立 Pi 进程。
- 支持通过稳定的 `agent_id` 恢复已经结束的子会话；resume 只返回本轮新增结果。
- 内置 `coder`、`explore`、`reviewer`、`documentalist` 和 `generalist`，并加载用户级和受信任项目级的自定义 agent。
- 直接读取 Pi 当前可用模型和 `/scoped-models` 范围，把已配置的精确 `model + thinking` 组合作为新建委派候选。目录逐组合展示模型、强度、难度、label、模态与标志性能力；`thinking_supported` 始终是 Pi 技术能力上限。
- 为每个 agent 保存不可变的提示词、工具、模型和推理强度快照。父会话分支恢复历史 agent 时复制子会话，避免并发写入同一文件。
- 使用会话级并发池，支持排队、取消、超时、部分失败和每任务输出限制。
- 在 `Agent` 工具行中显示状态、模型与推理强度、执行时间、输出速度、缓存比例和上下文占用；展开视图保留 prompt、工具活动、输出和诊断。
- 提供 `/scoped-agents` 和 `/agents` 命令，并包含 `sharp-log-exploration` 日志探索 skill、`sharp-review-standard` 代码评审 skill 与 `sharp-write-model-info` 模型与思考强度配置 skill。
- 子进程沿用正常扩展发现机制，兼容可选的 pi-model-calibrate。

本扩展不提供后台委派、运行中 steer、直接聊天、`SubagentWorkflow`、worktree 隔离或底部运行时面板。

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

## 配置

用户级配置位于 `getAgentDir()/sharp-agents/`：

```text
config.toml
model_info.toml
```

受信任项目可以在 `.pi/sharp-agents/` 中提供同名文件。项目级 `config.toml` 可以覆盖执行参数，但不能包含 `scoped_agents`。项目级模型信息按完整表键（等于派生 label）覆盖用户级条目；合并后再次校验 label 和规范化 `model + thinking` 唯一性。

从示例开始：

```bash
mkdir -p ~/.pi/agent/sharp-agents
cp examples/config.toml ~/.pi/agent/sharp-agents/config.toml
cp examples/model_info.toml ~/.pi/agent/sharp-agents/model_info.toml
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

模型信息文件不是模型启用名单，但新建委派只接受“Pi 运行时可用 ∩ scopedModels 允许 ∩ 已配置精确 model+thinking”的组合。未配置模型或组合不能由主 Agent 自由使用，工具层会拒绝。非空 scope 只限制基础模型；条目的 `thinkingLevel` 不是显式委派强度白名单。

`model_info.toml` 使用 `version = 2`，每个表是一组独立配置，例如 `[models."k3.1-pro-high"]`。必填字段为 `model`、`thinking`、`difficulty`、`label`；`signature_capabilities` 默认 `[]`，`modalities` 默认 `["text"]`。表键与 label 都等于“完整 model 去掉首个 provider/ 前缀后的 modelId + `-` + thinking”。同一模型可以有多个强度，但同一 `model + thinking` 和 label 必须唯一。完整示例见 `examples/model_info.toml`。

难度 `L0` 表示简单信息检索与获取、日志筛选与统计、文本翻译等不太依赖思考能力的任务;`L1` 是低风险、规则明确的工程任务;`L2` 需要较强推理、综合分析或架构判断;`L3` 是极高难度或风险。普通路由优先同难度,再向更高难度兜底。`signature_capabilities` 只填图片识别等确有区分度的标记，不把普通任务类型当作通用能力清单，无标记时用 `[]`。任务有标志性能力需求时优先匹配能力，允许高难度组合下沉承接低难度任务(例如 `difficulty=L2` 且含"图片识别"的 `k3.1-pro-high` 可承接 `L0`/`L1` 图片任务),但低难度组合不能凭标记越级承接高难度任务,也不能绕过 scope、模态或运行时强度等硬限制。

`model_info.toml` 的 v1 和已删除的 `billing_type`、`size`、`strengths`、`excluded_tasks`、`notes`、`thinking_levels` 会明确报错，不会静默沿用。用户级文件缺失且合并后的受信任项目配置也没有有效候选时，扩展才显示初始化提示，只提供运行时模型信息并指导用户手动调用 `/skill:sharp-write-model-info`，不会猜测难度或能力；项目-only 配置已有合法候选时不显示。该 skill 全量重建配置，未列出的旧组合会在确认后删除；写入并执行 `/reload` 后生效。

## Agent 定义

内置定义位于 `resources/agents/`。用户级定义位于 `getAgentDir()/agents/*.md`，项目级定义位于 `.pi/agents/*.md`。同名覆盖顺序是内置、用户级、受信任项目级。

```markdown
---
name: explore
description: 只读探索项目结构并返回压缩后的调查结果
tools: read, grep, find, ls
---

你是项目探索 agent。只读调查指定范围，返回相关文件、关键符号、调用关系和未解决问题。
```

`name`、`description` 和正文必填，`tools` 可选。省略 `tools` 表示使用子进程默认工具。`model`、`thinking` 和 `thinkingLevel` 不会生效；模型和推理强度只能来自 `Agent` 调用。

项目级同名覆盖不能扩大前一层定义的工具权限。两层都省略 `tools` 时可以继续继承；两层都显式声明时，项目列表必须是前一层列表的子集。由于父会话的活动工具不等于子进程默认工具，一层省略而另一层显式声明的非对称覆盖会被保守拒绝。新发现的项目级 agent 仍按项目信任和执行确认流程处理。

## 委派任务

新建模式使用 `subagent_arr`。数组长度为 1 时是单个委派，大于 1 时共享全局限流队列并行执行：

```json
{
  "subagent_arr": [
    {
      "label": "small-model-low",
      "agent_type": "explore",
      "prompt": "只读调查认证模块。说明相关文件、入口函数、调用关系和测试位置，不要修改文件。",
      "model": "provider-a/small-model",
      "thinking": "low"
    }
  ]
}
```

每个任务都必须提供 `agent_type`、非空 `prompt`、精确 `model` 和 `thinking`。新建任务的 `label` 应把目录中的配置 label 原样传给工具，使主 Agent 能明确引用所选组合。同一组合 label 可跨调用复用，但一次 `subagent_arr` 内必须唯一；同一调用内多个任务选择同一组合时，必须拆成不同 `Agent` 调用，不得擅改 label、追加后缀或改成任务标题。不同调用可复用同一 label，具体任务描述放在 `prompt`。

恢复模式使用 `resume` 和 `prompt`，每次只恢复一个 agent：

```json
{
  "resume": "agent-01JYC8M4E8N2K3Q6N0W4E4P0Z7",
  "prompt": "根据最新类型错误继续修复。保留上一轮修改，运行受影响的类型检查，并返回本轮新增改动和验证结果。"
}
```

resume 沿用创建时的 agent、工具、模型和推理强度，但会重新检查当前启用名单、模型可用性、scoped models、Pi 对原推理强度的支持、工作目录和项目信任。后来修改模型信息文件不会改写旧快照，也不会单独阻止 resume。需要改变执行配置时，新建 agent 并传递必要的 handoff。

模型不可用、agent 被禁用、配置损坏、超时或 provider 报错都会作为结构化失败返回。扩展不会自动重试、替换模型或把失败解释为需要升级难度。

## 命令

### `/scoped-agents`

编辑用户级 `config.toml` 中的全局 `scoped_agents.enabled`。选择全部启用时删除该字段，全部禁用时写入空数组，部分启用时保留暂时未发现的已有条目。

保存只修改磁盘，不改变当前会话已经生效的快照。执行 `/reload` 后，新名单才会影响路由目录、新建和 resume。禁用类型不会取消已经运行的任务。

### `/agents`

在对话中添加一次性的文本诊断，包括配置路径、agent 来源和启停状态、模型范围、运行数量、持久 agent ID 和子会话位置。该命令不会打开常驻面板，也不能用于直接消息或脚本编排。

## 持久数据与安全

子会话、不可变提示词快照、运行记录和事件诊断保存在 `getAgentDir()/sharp-agents/sessions/` 下，并按父会话和 agent ID 分目录。普通 `/resume` 不会列出这些私有子会话。

记录会跨 `/reload` 和进程重启保留。本版本不自动清理记录；删除前请确认对应父会话分支不再需要 resume。会话和事件流可能包含敏感代码或用户内容，应限制目录访问并谨慎分享。

子进程拥有当前用户的操作系统权限，不是沙箱。工具 allowlist 只限制工具暴露；显式列表还会排除 `mcp__*`，避免 MCP 工具绕过只读边界。项目级 agent 是仓库控制的提示词，必须同时通过项目信任、配置允许范围和执行确认。不要在不可信仓库中启用项目级 agent。

## 开发与验证

```bash
npm install
npm run check
```

测试包括配置、agent 覆盖、模型目录、并发与取消、持久记录、JSONL 执行器、指标格式，以及使用本地受控 provider 的真实 Pi 子进程集成测试。真实子进程测试默认运行，不访问外部模型服务；需要只跑其他测试时，可以设置 `SHARP_AGENTS_REAL_PI_TESTS=0`。

主要模块位于 `src/`：配置和目录加载与执行管理分离，`tool.ts` 只接受显式路由结果，`execution-manager.ts` 不再根据任务内容改选模型。
