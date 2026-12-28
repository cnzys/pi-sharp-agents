import { createHash } from "node:crypto";
import type { UserMessage } from "@earendil-works/pi-ai";
import type {
  ContextEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";

const AGENT_TOOL_NAME = "Agent";
const SCHEMA_VALIDATION_PREFIX = 'Validation failed for tool "Agent":';

const CREATE_SHAPE =
  '{"subagent_arr":[{"mode":"create","label":"<任务标题>","agent_type":"<当前启用的确切 agent_type>","model":"<当前目录中的确切 provider/modelId>","thinking":"<来自同一条目录记录的 thinking>","prompt":"<任务指令>"}]}';
const RESUME_SHAPE =
  '{"subagent_arr":[{"mode":"resume","label":"<新任务标题>","resume":"<此前运行返回的真实 agent_id>","prompt":"<新指令>"}]}';

export type AgentSchemaFailureMode = "create" | "resume" | "mixed" | "unknown";

export interface AgentSchemaFailureSummary {
  /** 原始参数与错误文本的短哈希前缀，不可逆。 */
  signature: string;
  mode: AgentSchemaFailureMode;
  missingFields: string[];
  repeats: number;
}

export interface AgentSchemaGuardDiagnostics {
  schemaRejected: number;
  identicalResend: number;
  correctionsInjected: number;
  lastFailure?: AgentSchemaFailureSummary;
}

export interface AgentContextCorrectionResult {
  messages: ContextEvent["messages"];
}

interface PendingCorrection {
  mode: AgentSchemaFailureMode;
  missingFields: string[];
  repeats: number;
}

/** 对对象键排序的稳定序列化，使签名不受属性插入顺序影响。 */
function stableStringify(value: unknown): string {
  if (value === null) return "null";
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "undefined") return "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type?: unknown; text?: unknown } =>
        Boolean(part) && typeof part === "object",
    )
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}

function extractSchemaErrorText(result: unknown): string | undefined {
  const text = resultText(result);
  return text.startsWith(SCHEMA_VALIDATION_PREFIX) ? text : undefined;
}

function parseMissingFields(errorText: string): string[] {
  const validationSection =
    errorText.split(/\r?\n\s*\r?\nReceived arguments:/, 1)[0] ?? errorText;
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const line of validationSection.split(/\r?\n/)) {
    const match = /^\s*-\s+([^:]+):\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const path = match[1]!.trim();
    const message = match[2]!;
    if (!/missing|required/i.test(message)) continue;
    const requiredProperty = /required property ['"]([^'"]+)['"]/i.exec(
      message,
    )?.[1];
    const segments = path.split(".").filter(Boolean);
    const lastSegment = segments.at(-1);
    const field =
      requiredProperty ??
      (lastSegment && /^\d+$/.test(lastSegment) ? path : lastSegment) ??
      path;
    if (!field || seen.has(field)) continue;
    seen.add(field);
    fields.push(field);
  }
  return fields;
}

function parseMode(rawArgs: unknown): AgentSchemaFailureMode {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    return "unknown";
  const tasks = (rawArgs as Record<string, unknown>).subagent_arr;
  if (!Array.isArray(tasks) || tasks.length === 0) return "unknown";
  const modes = new Set<"create" | "resume">();
  for (const task of tasks) {
    if (!task || typeof task !== "object" || Array.isArray(task)) continue;
    const mode = (task as Record<string, unknown>).mode;
    if (mode === "create" || mode === "resume") modes.add(mode);
  }
  if (modes.size === 1) return [...modes][0]!;
  if (modes.size > 1) return "mixed";
  return "unknown";
}

function buildCorrectionMessage(correction: PendingCorrection): string {
  const lines = [
    `Agent 参数 schema 校验已连续 ${correction.repeats} 次以相同参数失败。校验在执行前失败，因此没有执行任何操作，也没有启动任务。`,
  ];
  if (correction.mode === "create" || correction.mode === "resume") {
    lines.push(`当前模式：${correction.mode}。`);
  } else if (correction.mode === "mixed") {
    lines.push("当前模式：create 与 resume 条目混合。");
  } else {
    lines.push("当前模式：unknown（无法可靠解析）。");
  }
  if (correction.missingFields.length > 0) {
    lines.push(`缺少的必填字段：${correction.missingFields.join(", ")}。`);
  } else {
    lines.push("无法从校验错误中可靠解析缺少的字段。");
  }
  lines.push(
    '请根据上方的校验错误和 "Received arguments" 修正参数，然后发送一次修正后的 Agent 调用。不要原样重发相同参数；绝不虚构 agent_type、model、thinking 或 agent_id。',
  );
  if (correction.mode === "create") {
    lines.push(
      `最简 create 形状（6 个字段全部必填；省略 resume）：${CREATE_SHAPE}`,
    );
  } else if (correction.mode === "resume") {
    lines.push(`最简 resume 形状（4 个字段全部必填）：${RESUME_SHAPE}`);
  } else {
    lines.push(
      `最简 create 形状（6 个字段全部必填；省略 resume）：${CREATE_SHAPE}`,
      `最简 resume 形状（4 个字段全部必填）：${RESUME_SHAPE}`,
    );
  }
  return lines.join("\n");
}

/**
 * 会话级守卫，针对 Agent schema 校验失败。
 *
 * 对非法参数，Pi 会跳过 `tool_call`/`tool_result` 且从不执行 `execute()`，因此 schema 失败
 * 只能通过 `tool_execution_start`（原始参数）与 `tool_execution_end`（错误结果）观察。
 * 同一失败签名连续重复时，会在下一次 `context` 钩子追加一条纠正消息；
 * 守卫从不重试、执行或改写参数。
 */
export class AgentToolGuard {
  private readonly rawArgsByCallId = new Map<string, unknown>();
  private lastSignature: string | undefined;
  private repeatCount = 0;
  private correctionInjectedForStreak = false;
  private pendingCorrection: PendingCorrection | undefined;
  private schemaRejected = 0;
  private identicalResend = 0;
  private correctionsInjected = 0;
  private lastFailure: AgentSchemaFailureSummary | undefined;

  handleToolExecutionStart(event: ToolExecutionStartEvent): void {
    if (event.toolName !== AGENT_TOOL_NAME) return;
    this.rawArgsByCallId.set(event.toolCallId, event.args);
  }

  handleToolExecutionEnd(event: ToolExecutionEndEvent): void {
    if (event.toolName !== AGENT_TOOL_NAME) return;
    const rawArgs = this.rawArgsByCallId.get(event.toolCallId);
    this.rawArgsByCallId.delete(event.toolCallId);

    if (!event.isError) {
      this.clearRepeatState();
      return;
    }
    // 原生 schema 校验在 execute() 之前失败，Pi 会省略 durationMs；真正执行过的错误才带有它。
    if (event.durationMs !== undefined) return;

    const errorText = extractSchemaErrorText(event.result);
    if (!errorText) return;

    this.schemaRejected += 1;
    const signature = createHash("sha256")
      .update(stableStringify(rawArgs))
      .update("\n")
      .update(errorText)
      .digest("hex");
    const mode = parseMode(rawArgs);
    const missingFields = parseMissingFields(errorText);

    if (signature === this.lastSignature) {
      this.repeatCount += 1;
      this.identicalResend += 1;
    } else {
      this.lastSignature = signature;
      this.repeatCount = 1;
      this.correctionInjectedForStreak = false;
      this.pendingCorrection = undefined;
    }

    this.lastFailure = {
      signature: signature.slice(0, 12),
      mode,
      missingFields,
      repeats: this.repeatCount,
    };

    if (this.pendingCorrection) {
      this.pendingCorrection = {
        mode,
        missingFields,
        repeats: this.repeatCount,
      };
    } else if (this.repeatCount === 2 && !this.correctionInjectedForStreak) {
      this.pendingCorrection = {
        mode,
        missingFields,
        repeats: this.repeatCount,
      };
    }
  }

  handleContext(event: ContextEvent): AgentContextCorrectionResult | undefined {
    const pending = this.pendingCorrection;
    if (!pending) return undefined;
    this.pendingCorrection = undefined;
    this.correctionInjectedForStreak = true;
    this.correctionsInjected += 1;
    const message: UserMessage = {
      role: "user",
      content: [{ type: "text", text: buildCorrectionMessage(pending) }],
      timestamp: Date.now(),
    };
    return { messages: [...event.messages, message] };
  }

  diagnostics(): AgentSchemaGuardDiagnostics {
    return {
      schemaRejected: this.schemaRejected,
      identicalResend: this.identicalResend,
      correctionsInjected: this.correctionsInjected,
      ...(this.lastFailure
        ? {
            lastFailure: {
              ...this.lastFailure,
              missingFields: [...this.lastFailure.missingFields],
            },
          }
        : {}),
    };
  }

  dispose(): void {
    this.rawArgsByCallId.clear();
    this.clearRepeatState();
  }

  private clearRepeatState(): void {
    this.lastSignature = undefined;
    this.repeatCount = 0;
    this.correctionInjectedForStreak = false;
    this.pendingCorrection = undefined;
  }
}
