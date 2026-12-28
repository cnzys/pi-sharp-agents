import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveModel, resolveRuntimeModel } from "./catalog.ts";
import {
  MAX_TASKS_PER_CALL,
  SUBAGENT_ENV,
  THINKING_LEVELS,
} from "./constants.ts";
import type { ExecutionManager } from "./execution-manager.ts";
import type { RecordStore } from "./record-store.ts";
import {
  renderAgentCall,
  renderAgentResult,
  type AgentRendererState,
} from "./renderer.ts";
import {
  aggregateUsage,
  createFailureRun,
  createRun,
  formatRunForModel,
  isFailedRun,
} from "./run-record.ts";
import type {
  AgentDefinition,
  AgentRecord,
  AgentRegistry,
  AgentRun,
  AgentToolDetails,
  AgentToolInput,
  AgentToolMode,
  ConfigSnapshot,
  ExecutionRequest,
  FailureKind,
  ModelPoolEntry,
  ModelRuntimeEntry,
  NewTaskInput,
  ResumeTaskInput,
  TaskInput,
} from "./types.ts";

const CreateTaskItem = Type.Object(
  {
    mode: Type.Literal("create", {
      description: '精确字面量 "create"（区分大小写）。',
    }),
    label: Type.String({
      description: "以用户语言书写的任务标题：单行、1-80 字符、本批次内唯一。",
      minLength: 1,
      maxLength: 80,
    }),
    agent_type: Type.String({
      description: "'## 当前启用的 Agent' 中某个已启用 agent 的确切名称。",
    }),
    model: Type.String({
      description:
        "'## 当前可用模型（委派候选）' 中某条记录的确切 provider/modelId。",
    }),
    thinking: StringEnum(THINKING_LEVELS, {
      description: "必须与 model 来自同一条记录的 thinking= 值完全一致。",
    }),
    prompt: Type.String({
      description: "自包含的任务指令：目标、范围与验收标准。",
    }),
  },
  { additionalProperties: false },
);

const ResumeTaskItem = Type.Object(
  {
    mode: Type.Literal("resume", {
      description: '精确字面量 "resume"（区分大小写）。',
    }),
    label: Type.String({
      description: "本次运行的新标题：单行、trim 后 1-80 字符、本批次内唯一。",
      minLength: 1,
    }),
    resume: Type.String({
      description: "此前可见运行返回的真实 agent_id；绝不虚构 ID。",
    }),
    prompt: Type.String({
      description: "新指令；agent_type、model 与 thinking 自动沿用。",
    }),
  },
  { additionalProperties: false },
);

const TaskItem = Type.Union([CreateTaskItem, ResumeTaskItem]);

export const AgentParams = Type.Object(
  {
    subagent_arr: Type.Array(TaskItem, {
      minItems: 1,
      maxItems: MAX_TASKS_PER_CALL,
      description:
        "包含 1-8 个任务的必填有序数组；create 与 resume 条目可混合；一次调用是一个批次，共享同一个并发池。",
    }),
  },
  { additionalProperties: false },
);

export interface AgentToolRuntime {
  pi: ExtensionAPI;
  /**
   * 会话级状态：在 session_start 中由 initialize() 创建或重建，加载时不存在。
   * index.ts 通过 getter 暴露实时值；调用方必须容忍 undefined。
   */
  records: RecordStore | undefined;
  manager: ExecutionManager | undefined;
  getConfig(): ConfigSnapshot | undefined;
  getConfigError(): string | undefined;
  getRegistry(): AgentRegistry;
  getModelPoolEntries(): Record<string, ModelPoolEntry>;
}

interface PreparedTask {
  index: number;
  request: ExecutionRequest;
}

const CREATE_FIELDS = [
  "mode",
  "label",
  "agent_type",
  "prompt",
  "model",
  "thinking",
] as const;
const RESUME_FIELDS = ["mode", "label", "resume", "prompt"] as const;
const CREATE_SHAPE =
  "{ mode: create, label, agent_type, model, thinking, prompt }";
const CREATE_SHAPE_HINT = `使用完整的 create 形状 ${CREATE_SHAPE} 并省略 resume。`;
const RESUME_OR_CREATE_HINT = `用此前可见运行返回的真实 agent_id 进行 resume，或使用 mode=create 携带 ${CREATE_SHAPE}；绝不虚构 ID。`;
const CREATE_MODEL_RECOVERY =
  "从当前 '## 当前可用模型（委派候选）' 目录中的同一条记录复制 model 与 thinking：model 必须等于该记录的 model= 值，thinking 必须等于该记录的 thinking= 值；绝不从运行时基础模型目录或 thinking_supported 中取这两个值。";
const RESUME_MODEL_RECOVERY =
  "resume 沿用原 model 与 thinking，不能覆盖；此失败通常来自运行时模型可用性或 scoped models 变化。请恢复模型可用性/范围，或携带自包含 handoff 和当前目录中的可用模型完整发起 mode=create。";
const RESUME_UNRECOVERABLE_HINT =
  "如果该 resume 无法按原样恢复，而你需要不同的模型、配置、工作目录或 prompt 快照设置，请携带自包含 handoff 完整发起 mode=create；绝不虚构 resume ID。";

function disabledAgentMessage(agentType: string): string {
  return `agent_type ${agentType} 在当前会话中已禁用。请从当前 '## 当前启用的 Agent' 目录中选择一个确切已启用的 agent_type。只有用户能修改 config.toml（scoped_agents.enabled）中的启用列表；磁盘修改需要 /reload 才生效，而 /reload 会取消所有活动与排队任务，因此必须等待全部任务结束后再执行。`;
}

/** 应用选定任务白名单，并在 Pi 类型强制转换前剔除允许字段中的空值或非字符串值。 */
export function prepareAgentArguments(args: unknown): AgentToolInput {
  if (!args || typeof args !== "object" || Array.isArray(args))
    return args as AgentToolInput;
  const input = args as Record<string, unknown>;
  if (!Array.isArray(input.subagent_arr))
    return input as unknown as AgentToolInput;
  const subagent_arr = input.subagent_arr.map((task) => {
    if (!task || typeof task !== "object" || Array.isArray(task)) return task;
    const source = task as Record<string, unknown>;
    if (source.mode !== "create" && source.mode !== "resume") return task;
    const fields = source.mode === "resume" ? RESUME_FIELDS : CREATE_FIELDS;
    const prepared: Record<string, unknown> = {};
    for (const field of fields) {
      if (!Object.hasOwn(source, field)) continue;
      const value = source[field];
      if (field === "mode") {
        prepared[field] = value;
        continue;
      }
      // Pi 会把 null 和标量值强制转成字符串；剔除所有非字符串值，让必填字段校验拒绝它。
      if (typeof value !== "string" || value === "") continue;
      prepared[field] = value;
    }
    return prepared;
  });
  return { ...input, subagent_arr } as unknown as AgentToolInput;
}

function isResumeTask(task: TaskInput): task is ResumeTaskInput {
  return task.mode === "resume";
}

function taskMode(tasks: TaskInput[]): AgentToolMode {
  const resumeCount = tasks.filter(isResumeTask).length;
  if (resumeCount === 0) return "create";
  return resumeCount === tasks.length ? "resume" : "mixed";
}

function failureInput(task: TaskInput, records: RecordStore | undefined) {
  if (isResumeTask(task)) {
    const agentId = task.resume?.trim() ?? "";
    const validatedLabel = validateResumeLabel(task.label);
    return resumeRunInput(
      agentId,
      task.prompt?.trim() ?? "",
      validatedLabel.label ?? "（缺少任务标题）",
      records?.get(agentId),
    );
  }
  return {
    kind: "create" as const,
    label: task.label?.trim() || "（缺少任务标题）",
    agentType: task.agent_type || "unknown",
    model: task.model || "unknown",
    thinking: task.thinking,
    prompt: task.prompt ?? "",
  };
}

function resumeRunInput(
  agentId: string,
  prompt: string,
  label: string,
  existing: AgentRecord | undefined,
) {
  return {
    kind: "resume" as const,
    agentId,
    runIndex: existing?.runCount ? existing.runCount + 1 : 0,
    label,
    agentType: existing?.agentType ?? "unknown",
    model: existing?.requestedModel ?? "unknown",
    thinking: existing?.requestedThinking ?? ("off" as const),
    prompt,
  };
}

function validateResumeLabel(label: string): {
  label?: string;
  error?: string;
} {
  if (!label.trim()) {
    return {
      error: "resume 必须提供 label；请用用户语言为本次运行提供一个非空标题",
    };
  }
  const normalized = label.trim();
  if (normalized.length > 80 || /[\r\n\0]/.test(label)) {
    return { error: "无效的 resume label：请使用不超过 80 字符的单行标题" };
  }
  return { label: normalized };
}

function isEnabled(config: ConfigSnapshot, agentType: string): boolean {
  return (
    config.scopedAgents === undefined || config.scopedAgents.includes(agentType)
  );
}

function validateTaskShapes(
  tasks: TaskInput[],
  config: ConfigSnapshot,
): Array<string | undefined> {
  const errors: Array<string | undefined> = new Array(tasks.length);
  if (
    tasks.length >
    Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)
  ) {
    const error = `任务数必须在 1 到 ${Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)} 之间`;
    return tasks.map(() => error);
  }
  const labels = new Map<number, string>();
  for (const [index, task] of tasks.entries()) {
    if (isResumeTask(task)) {
      const validated = validateResumeLabel(task.label);
      if (validated.error) errors[index] = validated.error;
      else if (validated.label) labels.set(index, validated.label);
      if (!task.resume.trim())
        errors[index] ||=
          `第 ${index + 1} 个任务必须提供 resume。${RESUME_OR_CREATE_HINT}`;
      if (!task.prompt.trim())
        errors[index] ||=
          `${validated.label ?? `第 ${index + 1} 个任务`}必须提供 prompt`;
      continue;
    }
    const label = task.label.trim();
    const missing: string[] = [];
    if (!label) missing.push("label");
    else if (/[\r\n\0]/.test(label)) {
      errors[index] =
        `第 ${index + 1} 个任务的 label 无效：请使用不超过 80 字符的单行标题。${CREATE_SHAPE_HINT}`;
    } else labels.set(index, label);
    if (!task.agent_type.trim()) missing.push("agent_type");
    if (!task.prompt.trim()) missing.push("prompt");
    if (!task.model.trim()) missing.push("model");
    if (missing.length > 0) {
      const labelError = missing.includes("label")
        ? `第 ${index + 1} 个任务必须提供 label；请用用户语言提供一个非空任务标题。`
        : "";
      errors[index] ||=
        `${labelError}第 ${index + 1} 个任务缺少必填 create 字段：${missing.join(", ")}。${CREATE_SHAPE_HINT}`;
    }
  }
  const labelIndices = new Map<string, number[]>();
  for (const [index, label] of labels) {
    const indices = labelIndices.get(label) ?? [];
    indices.push(index);
    labelIndices.set(label, indices);
  }
  for (const [label, indices] of labelIndices) {
    if (indices.length < 2) continue;
    for (const index of indices) {
      errors[index] ||=
        `重复的任务 label：${label}。同一个 subagent_arr 中每个任务必须有唯一的标题。`;
    }
  }
  return errors;
}

async function confirmProjectAgents(
  ctx: ExtensionToolContext,
  config: ConfigSnapshot,
  definitions: AgentDefinition[],
): Promise<string | undefined> {
  const projectAgents = definitions.filter(
    (definition) => definition.source === "project",
  );
  if (projectAgents.length === 0) return undefined;
  if (!ctx.isProjectTrusted()) return "项目级 agent 需要项目当前处于受信任状态";
  if (!config.execution.confirmProjectAgents) return undefined;
  if (!ctx.hasUI) return "项目级 agent 需要确认，但当前模式无法显示确认对话框";
  const sources = projectAgents
    .map((definition) => `- ${definition.name}: ${definition.filePath}`)
    .filter((line, index, lines) => lines.indexOf(line) === index)
    .join("\n");
  const approved = await ctx.ui.confirm(
    "Run project-local agents?",
    `${sources}\n\nThese definitions are controlled by the repository. Continue only if you trust them.`,
  );
  return approved ? undefined : "用户未批准该项目级 agent";
}

function resolveTaskModel(
  ctx: ExtensionToolContext,
  model: string,
  thinking: NewTaskInput["thinking"],
  modelPoolEntries: Record<string, ModelPoolEntry>,
  respectModelPool = true,
): { entry?: ModelRuntimeEntry; kind?: FailureKind; message?: string } {
  const resolved = respectModelPool
    ? resolveModel(ctx, model, thinking, modelPoolEntries)
    : resolveRuntimeModel(ctx, model);
  const modelRecovery = respectModelPool
    ? CREATE_MODEL_RECOVERY
    : RESUME_MODEL_RECOVERY;
  if (!resolved.entry) {
    if (respectModelPool) {
      const runtime = resolveRuntimeModel(ctx, model);
      if (runtime.entry && !runtime.entry.thinkingLevels.includes(thinking)) {
        return {
          kind: "unsupported_thinking",
          message: `${model} 不支持 thinking=${thinking}；Pi 支持：${runtime.entry.thinkingLevels.join(", ")}。${modelRecovery}`,
        };
      }
    }
    return {
      kind: "model_unavailable",
      message: `${resolved.error ?? `模型不可用：${model}`} ${modelRecovery}`,
    };
  }
  if (!resolved.entry.thinkingLevels.includes(thinking)) {
    return {
      kind: "unsupported_thinking",
      message: `${model} 不支持 thinking=${thinking}；Pi 支持：${resolved.entry.thinkingLevels.join(", ")}。${modelRecovery}`,
    };
  }
  return { entry: resolved.entry };
}

function progressText(
  mode: AgentToolMode,
  results: Array<AgentRun | undefined>,
): string {
  const present = results.filter((run): run is AgentRun => Boolean(run));
  const completed = present.filter((run) => run.status === "completed").length;
  const failed = present.filter(isFailedRun).length;
  const running = present.filter((run) => run.status === "running").length;
  const queued = present.filter((run) => run.status === "queued").length;
  return `Agent ${mode}：${completed + failed}/${results.length} 已完成，${running} 运行中，${queued} 排队中`;
}

function makeResult(
  mode: AgentToolMode,
  results: AgentRun[],
  final: boolean,
): AgentToolResult<AgentToolDetails> {
  const isError = results.some(isFailedRun);
  const details: AgentToolDetails = { mode, results, isError };
  const usage = final ? aggregateUsage(results) : undefined;
  return {
    content: [
      {
        type: "text",
        text: final
          ? results.map(formatRunForModel).join("\n\n---\n\n")
          : progressText(mode, results),
      },
    ],
    details,
    isError,
    ...(usage ? { usage } : {}),
  };
}

export function createAgentTool(runtime: AgentToolRuntime) {
  return defineTool<typeof AgentParams, AgentToolDetails, AgentRendererState>({
    name: "Agent",
    label: "Agent",
    description: `把任务委派给持久子代理进程。多个委派操作合并到一起作为同一批工具调用执行：委派操作按顺序运行，结果以单个列表返回，共享同一个并发池。
入参对象属性说明
  subagent_arr：必填数组，内部的每个对象都是一个委派操作；数组里的对象必须是以下两种抽象类型之一。
    create对象 —— 由以下 6 个必填属性组成，代表'新建subagent'操作：
      mode: 固定填写"create"
      label: 单行任务标题，最多80个字符
      agent_type: '## 当前启用的 Agent'章节中某个已启用 agent 的确切名称
      model: '## 当前可用模型（委派候选）'章节中某条记录的确切 provider/modelId
      thinking: 同一条记录的 thinking 值
      prompt: 本次传递给subagent的提示词
    resume对象 —— 由以下 4 个必填属性组成，代表'resume subagent'操作：
      mode: 固定填写"resume"
      label: 本次运行的新标题，最多80个字符
      resume: 已存在实例的真实 agent_id，用于定位本次要resume的是哪个subagent
      prompt: 本次传递给subagent的提示词
规则：根据元素类型填写其自身的必填字段；resume 沿用已存在实例的 agent_type、model 与 thinking；绝不虚构 agent_id。
create 示例：{"subagent_arr":[{"mode":"create","label":"梳理认证模块","agent_type":"explore","model":"provider-a/small-model","thinking":"low","prompt":"只读调查认证模块，返回入口函数与调用关系。"}]}
resume 示例：{"subagent_arr":[{"mode":"resume","label":"修复登录接口类型错误","resume":"<real agent_id>","prompt":"继续修复登录接口。"}]}
报错说明："Validation failed" 表示没有任务运行；请对照 Received arguments 修正条目后重发，绝不原样重发。条目级预检失败只影响该条目；其他有效条目仍会运行。与条目级失败不同，超过 max_tasks_per_call 配置的批次会被整体拒绝。每条返回的错误消息都会说明修复方式。`,
    promptSnippet:
      "Agent 只接受 subagent_arr：create={mode:create,label,agent_type,model,thinking,prompt}；resume={mode:resume,label,resume,prompt}，resume 必须用真实 agent_id，绝不用虚构 ID",
    parameters: AgentParams,
    executionMode: "parallel",
    prepareArguments: prepareAgentArguments,

    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = prepareAgentArguments(rawParams);
      const tasks = params.subagent_arr;
      const mode = taskMode(tasks);
      // 每次调用都读取会话实时状态（工具在加载时注册，状态在 session_start 之后才赋值）
      const records = runtime.records;
      const manager = runtime.manager;
      if (process.env[SUBAGENT_ENV] === "1") {
        const results = tasks.map((task) =>
          createFailureRun(
            failureInput(task, records),
            "nested_delegation",
            "子代理不能继续委派其他子代理；请把后续请求返回给父 Agent",
          ),
        );
        return makeResult(mode, results, true);
      }
      const config = runtime.getConfig();
      const configError = runtime.getConfigError();
      if (!config || configError) {
        const results = tasks.map((task) =>
          createFailureRun(
            failureInput(task, records),
            "configuration_error",
            configError ?? "配置未初始化",
          ),
        );
        return makeResult(mode, results, true);
      }
      // 配置已就绪但会话状态缺失：要么 initialize() 失败，要么调用发生在绑定之前。
      if (!records || !manager) {
        const results = tasks.map((task) =>
          createFailureRun(
            failureInput(task, records),
            "configuration_error",
            "sharp-agents 会话状态尚未初始化；请等待会话启动完成后再重试（若持续出现，运行 /reload 或查看 /sharp-agents 诊断）",
          ),
        );
        return makeResult(mode, results, true);
      }
      return executeBatch(
        tasks,
        config,
        ctx,
        runtime,
        records,
        manager,
        signal,
        onUpdate,
      );
    },

    renderCall(args, theme, context) {
      return renderAgentCall(args as AgentToolInput, theme, context);
    },

    renderResult(result, options, theme, context) {
      return renderAgentResult(result, options, theme, context);
    },
  });
}

interface CreateCandidate {
  kind: "create";
  index: number;
  task: NewTaskInput;
  definition: AgentDefinition;
  entry: ModelRuntimeEntry;
}

interface ResumeCandidate {
  kind: "resume";
  index: number;
  task: ResumeTaskInput;
  definition: AgentDefinition;
  entry: ModelRuntimeEntry;
  existing: AgentRecord;
}

type TaskCandidate = CreateCandidate | ResumeCandidate;

async function executeBatch(
  tasks: TaskInput[],
  config: ConfigSnapshot,
  ctx: ExtensionToolContext,
  runtime: AgentToolRuntime,
  records: RecordStore,
  manager: ExecutionManager,
  signal: AbortSignal | undefined,
  onUpdate: ((result: AgentToolResult<AgentToolDetails>) => void) | undefined,
): Promise<AgentToolResult<AgentToolDetails>> {
  const mode = taskMode(tasks);

  const shapeErrors = validateTaskShapes(tasks, config);
  const results: Array<AgentRun | undefined> = new Array(tasks.length);
  const fail = (index: number, kind: FailureKind, message: string) => {
    const task = tasks[index];
    if (task)
      results[index] = createFailureRun(
        failureInput(task, records),
        kind,
        message,
      );
  };
  for (const [index, error] of shapeErrors.entries()) {
    if (error) fail(index, "invalid_request", error);
  }

  const registry = runtime.getRegistry();
  const candidates: TaskCandidate[] = [];
  const resumedAgentIds = new Set<string>();
  for (const [index, task] of tasks.entries()) {
    if (results[index]) continue;
    if (!isResumeTask(task)) {
      const definition = registry.agents.get(task.agent_type);
      if (!definition) {
        const available =
          [...registry.agents.keys()]
            .filter((name) => isEnabled(config, name))
            .sort()
            .join(", ") || "none";
        fail(
          index,
          "unknown_agent",
          `未知 agent_type：${task.agent_type}。请从当前 '## 当前启用的 Agent' 目录中选择一个确切已启用的 agent_type；不要虚构 agent 类型。可用：${available}`,
        );
        continue;
      }
      if (!isEnabled(config, task.agent_type)) {
        fail(index, "agent_disabled", disabledAgentMessage(task.agent_type));
        continue;
      }
      const resolved = resolveTaskModel(
        ctx,
        task.model,
        task.thinking,
        runtime.getModelPoolEntries(),
      );
      if (!resolved.entry) {
        fail(
          index,
          resolved.kind ?? "model_unavailable",
          resolved.message ?? "模型校验失败",
        );
        continue;
      }
      candidates.push({
        kind: "create",
        index,
        task,
        definition,
        entry: resolved.entry,
      });
      continue;
    }

    const agentId = task.resume.trim();
    if (resumedAgentIds.has(agentId)) {
      fail(
        index,
        "resume_busy",
        `同一批次中对 agent ${agentId} 重复 resume；每次调用对每个 agent 最多 resume 一次`,
      );
      continue;
    }
    resumedAgentIds.add(agentId);
    const existing = records.get(agentId);
    if (!existing) {
      fail(
        index,
        "unknown_resume",
        `未知或不可见的 agent ID：${agentId}。${RESUME_OR_CREATE_HINT}`,
      );
      continue;
    }
    if (
      manager.isAgentBusy(agentId) ||
      ["queued", "running"].includes(existing.runs.at(-1)?.status ?? "")
    ) {
      fail(index, "resume_busy", `agent ${agentId} 仍在运行`);
      continue;
    }
    if (
      existing.runs.length === 0 ||
      !existing.sessionFile ||
      !fs.existsSync(existing.sessionFile)
    ) {
      fail(
        index,
        "resume_unavailable",
        `持久化子会话缺失。${RESUME_UNRECOVERABLE_HINT}`,
      );
      continue;
    }
    try {
      if (!fs.statSync(existing.snapshotPath).isFile())
        throw new Error("不是文件");
      if (
        fs.readFileSync(existing.snapshotPath, "utf8") !==
        existing.agentSnapshot.systemPrompt
      ) {
        fail(
          index,
          "resume_unavailable",
          `不可变 prompt 快照已变更或已损坏。${RESUME_UNRECOVERABLE_HINT}`,
        );
        continue;
      }
    } catch {
      fail(
        index,
        "resume_unavailable",
        `不可变 prompt 快照缺失。${RESUME_UNRECOVERABLE_HINT}`,
      );
      continue;
    }
    try {
      records.sessions.ensureSubagentRestrictions(existing);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      fail(
        index,
        "resume_unavailable",
        `${reason} ${RESUME_UNRECOVERABLE_HINT}`,
      );
      continue;
    }
    if (!isEnabled(config, existing.agentType)) {
      fail(index, "agent_disabled", disabledAgentMessage(existing.agentType));
      continue;
    }
    const resolved = resolveTaskModel(
      ctx,
      existing.requestedModel,
      existing.requestedThinking,
      runtime.getModelPoolEntries(),
      false,
    );
    if (!resolved.entry) {
      fail(
        index,
        resolved.kind ?? "model_unavailable",
        resolved.message ?? "模型校验失败",
      );
      continue;
    }
    if (path.resolve(existing.cwd) !== path.resolve(ctx.cwd)) {
      fail(
        index,
        "resume_unavailable",
        `工作目录与原运行不同：${existing.cwd}。${RESUME_UNRECOVERABLE_HINT}`,
      );
      continue;
    }
    try {
      if (!fs.statSync(existing.cwd).isDirectory()) throw new Error("不是目录");
    } catch {
      fail(
        index,
        "resume_unavailable",
        `工作目录已不再有效：${existing.cwd}。${RESUME_UNRECOVERABLE_HINT}`,
      );
      continue;
    }
    if (existing.projectTrusted && !ctx.isProjectTrusted()) {
      fail(
        index,
        "project_agent_denied",
        "原运行需要项目信任，而该信任当前已不再有效",
      );
      continue;
    }
    candidates.push({
      kind: "resume",
      index,
      task,
      definition: { ...existing.agentSnapshot, ignoredDirectives: [] },
      entry: resolved.entry,
      existing,
    });
  }

  const denied = await confirmProjectAgents(
    ctx,
    config,
    candidates.map((candidate) => candidate.definition),
  );
  if (denied) {
    for (const candidate of candidates) {
      if (candidate.definition.source === "project")
        fail(candidate.index, "project_agent_denied", denied);
    }
  }

  const prepared: PreparedTask[] = [];
  for (const candidate of candidates) {
    if (results[candidate.index]) continue;
    try {
      let record: AgentRecord;
      let run: AgentRun;
      let prompt: string;
      let forkFromSessionFile: string | undefined;
      if (candidate.kind === "create") {
        const parentSessionFile = ctx.sessionManager.getSessionFile();
        record = records.sessions.createRecord({
          parentSessionId: ctx.sessionManager.getSessionId(),
          ...(parentSessionFile ? { parentSessionFile } : {}),
          label: candidate.task.label.trim(),
          definition: candidate.definition,
          model: candidate.task.model,
          thinking: candidate.task.thinking,
          contextWindow: candidate.entry.contextWindow,
          cwd: ctx.cwd,
          projectTrusted: ctx.isProjectTrusted(),
        });
        records.register(record, runtime.pi);
        prompt = candidate.task.prompt.trim();
        run = createRun(record, "create", prompt);
      } else {
        record = candidate.existing;
        if (
          candidate.existing.ownerParentSessionId !==
          ctx.sessionManager.getSessionId()
        ) {
          forkFromSessionFile = candidate.existing.sessionFile;
          record = records.cloneForParent(candidate.existing, ctx, runtime.pi);
        }
        // model 与 thinking 保持不变；刷新运行时上下文窗口，
        // 使本次运行的上下文百分比使用当前模型元数据。
        record.contextWindow = candidate.entry.contextWindow;
        prompt = candidate.task.prompt.trim();
        run = createRun(record, "resume", prompt, candidate.task.label.trim());
      }
      results[candidate.index] = run;
      prepared.push({
        index: candidate.index,
        request: {
          record,
          run,
          prompt,
          extensions: [...config.subagentExtensions],
          ...(forkFromSessionFile ? { forkFromSessionFile } : {}),
          timeoutSec: config.execution.taskTimeoutSec,
          onUpdate: (updated) => {
            results[candidate.index] = updated;
            emitUpdate();
          },
        },
      });
    } catch (error) {
      fail(
        candidate.index,
        candidate.kind === "resume" ? "resume_unavailable" : "unknown_failure",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const emitUpdate = () => {
    const present = results.filter((run): run is AgentRun => Boolean(run));
    onUpdate?.(makeResult(mode, present, false));
  };
  emitUpdate();
  if (prepared.length > 0) {
    const runs = await manager.runBatch(
      prepared.map((item) => item.request),
      signal,
    );
    for (const [batchIndex, run] of runs.entries()) {
      const item = prepared[batchIndex];
      if (item) results[item.index] = run;
    }
  }
  const finalResults = results.map((run, index) => {
    if (run) return run;
    const task = tasks[index]!;
    return createFailureRun(
      failureInput(task, records),
      "unknown_failure",
      "任务未产生结果",
    );
  });
  return makeResult(mode, finalResults, true);
}
