import type { Usage } from "@earendil-works/pi-ai";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES } from "./constants.ts";
import type {
  AgentRecord,
  AgentRun,
  FailureKind,
  ThinkingLevel,
} from "./types.ts";

export function emptyMetrics() {
  return { executionMs: 0, generationMs: 0, outputTokens: 0 };
}

export function createRun(
  record: AgentRecord,
  kind: "create" | "resume",
  prompt: string,
  label = record.label,
): AgentRun {
  return {
    agentId: record.id,
    runIndex: record.runCount + 1,
    kind,
    label,
    agentType: record.agentType,
    requestedModel: record.requestedModel,
    requestedThinking: record.requestedThinking,
    prompt,
    status: "queued",
    output: "",
    turns: 0,
    metrics: emptyMetrics(),
    activities: [],
  };
}

export interface FailureRunInput {
  agentId?: string;
  runIndex?: number;
  kind: "create" | "resume";
  label: string;
  agentType: string;
  model: string;
  thinking: ThinkingLevel;
  prompt: string;
}

export function createFailureRun(
  input: FailureRunInput,
  kind: FailureKind,
  message: string,
): AgentRun {
  return {
    agentId: input.agentId ?? "",
    runIndex: input.runIndex ?? 0,
    kind: input.kind,
    label: input.label,
    agentType: input.agentType,
    requestedModel: input.model,
    requestedThinking: input.thinking,
    prompt: input.prompt,
    status: kind === "aborted" ? "aborted" : "failed",
    output: "",
    error: { kind, message },
    turns: 0,
    metrics: emptyMetrics(),
    activities: [],
    finishedAt: new Date().toISOString(),
  };
}

function truncateEvidence(
  text: string,
  maxBytes: number,
  maxLines: number,
): string {
  const result = truncateHead(text, { maxBytes, maxLines });
  return result.truncated
    ? `${result.content}\n[... 已省略 ${result.totalBytes - result.outputBytes} 字节；完整内容见运行记录 ...]`
    : text;
}

// 面向主 Agent 的超时引导。超时通常意味着 worker 用尽了挂钟时间预算，
// 而非任务本身失败，因此模型需要明确的恢复指令。它不写入 run.error.message，
// 使持久化的诊断信息保持稳定的一句话。
const TIMEOUT_RESUME_RECOVERY =
  "恢复：本次运行可以 resume：优先使用 mode=resume，携带上面显示的真实 agent_id、一个新 label，以及自包含 prompt，告诉原 agent 基于其已有上下文、部分结果和文件改动继续。resume 是仍受 execution.task_timeout_sec 约束的新运行，不会绕过超时；扩展绝不自动重试。不要机械 resume：如果超时反复出现且没有实质进展，或证据表明任务需要拆分、工具或环境阻塞、配置不合适，请按证据调整（拆分任务、解除阻塞，或先等待所有排队和运行中的任务结束，再修改 config.toml 中的 execution.task_timeout_sec 并 /reload）。超时本身不是模型能力不足的证据。如果 resume 被拒绝（例如 resume_unavailable），请携带完整 handoff 发起 mode=create，绝不虚构 agent_id。";

const TIMEOUT_CREATE_RECOVERY =
  "恢复：本次运行没有可 resume 的持久化子会话（缺少会话文件或真实 agent_id），无法 resume；请携带完整 handoff 发起 mode=create，覆盖本次运行已产出的部分结果、证据和文件改动，绝不虚构 agent_id。超时本身不是模型能力不足的证据；如果同一任务再次超时，请拆分任务，或先等待所有排队和运行中的任务结束，再修改 config.toml 中的 execution.task_timeout_sec 并 /reload。扩展绝不自动重试。";

export function getFailureEvidence(run: AgentRun): string {
  const evidence: string[] = [];
  if (run.error) {
    evidence.push(
      `${run.error.kind}: ${truncateEvidence(run.error.message, 4000, 80)}`,
    );
    if (run.error.stopReason)
      evidence.push(`stopReason: ${run.error.stopReason}`);
    if (run.error.signal) evidence.push(`signal: ${run.error.signal}`);
    if (run.error.diagnosticPath)
      evidence.push(`diagnostics: ${run.error.diagnosticPath}`);
    if (run.error.stderr?.trim()) {
      evidence.push(
        `stderr:\n${truncateEvidence(run.error.stderr.trim(), 12 * 1024, 300)}`,
      );
    }
    // 恢复引导放在部分输出之前，避免超长的部分输出把它截掉。
    if (run.error.kind === "timeout") {
      evidence.push(
        run.sessionFile && run.agentId
          ? TIMEOUT_RESUME_RECOVERY
          : TIMEOUT_CREATE_RECOVERY,
      );
    }
  }
  if (run.output.trim())
    evidence.push(
      `部分输出：\n${truncateEvidence(run.output.trim(), 24 * 1024, 1000)}`,
    );
  return evidence.join("\n\n") || "（无输出）";
}

export function formatRunForModel(run: AgentRun): string {
  const header = [
    `### ${run.label} · ${run.status}`,
    `agent_id: ${run.agentId || "（未创建）"}`,
    `run_index: ${run.runIndex}`,
    `agent_type: ${run.agentType}`,
    `model: ${run.requestedModel}`,
    `thinking: ${run.requestedThinking}`,
    ...(run.outputPath ? [`output_file: ${run.outputPath}`] : []),
  ].join("\n");
  const body =
    run.status === "completed"
      ? run.output.trim() || "（无输出）"
      : getFailureEvidence(run);
  const location = run.diagnosticPath ?? run.error?.diagnosticPath;
  const noticeTarget = run.outputPath
    ? ` 完整输出文件：${run.outputPath}${location ? `；诊断：${location}` : ""}`
    : location
      ? ` 诊断：${location}`
      : " 完整输出已保留在运行记录中。";
  const omittedDigits = String(Buffer.byteLength(body, "utf8")).length;
  const maxNoticeBytes = Buffer.byteLength(
    `\n\n[输出已截断。${"9".repeat(omittedDigits)} 字节已省略。${noticeTarget}]`,
    "utf8",
  );
  const truncation = truncateHead(body, {
    maxBytes: Math.max(
      0,
      OUTPUT_MAX_BYTES - Buffer.byteLength(header, "utf8") - 2 - maxNoticeBytes,
    ),
    maxLines: OUTPUT_MAX_LINES - 12,
  });
  const notice = truncation.truncated
    ? `\n\n[输出已截断。${truncation.totalBytes - truncation.outputBytes} 字节已省略。${noticeTarget}]`
    : "";
  return `${header}\n\n${truncation.content}${notice}`;
}

function addOptional(target: number, value: number | undefined): number {
  return (
    target + (typeof value === "number" && Number.isFinite(value) ? value : 0)
  );
}

/** 只汇总消耗型用量。上下文快照仍按 run 保留在 details 中。 */
export function aggregateUsage(runs: AgentRun[]): Usage | undefined {
  const usages = runs
    .map((run) => run.usage)
    .filter((usage): usage is Usage => Boolean(usage));
  if (usages.length === 0) return undefined;
  const total: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  let hasReasoning = false;
  let hasImageOutput = false;
  let hasCacheWrite1h = false;
  for (const usage of usages) {
    total.input += usage.input;
    total.output += usage.output;
    total.cacheRead += usage.cacheRead;
    total.cacheWrite += usage.cacheWrite;
    total.totalTokens += usage.totalTokens;
    total.cost.input += usage.cost.input;
    total.cost.output += usage.cost.output;
    total.cost.cacheRead += usage.cost.cacheRead;
    total.cost.cacheWrite += usage.cost.cacheWrite;
    total.cost.total += usage.cost.total;
    if (usage.reasoning !== undefined) hasReasoning = true;
    if (usage.imageOutput !== undefined) hasImageOutput = true;
    if (usage.cacheWrite1h !== undefined) hasCacheWrite1h = true;
    total.reasoning = addOptional(total.reasoning ?? 0, usage.reasoning);
    total.imageOutput = addOptional(total.imageOutput ?? 0, usage.imageOutput);
    total.cacheWrite1h = addOptional(
      total.cacheWrite1h ?? 0,
      usage.cacheWrite1h,
    );
  }
  if (!hasReasoning) delete total.reasoning;
  if (!hasImageOutput) delete total.imageOutput;
  if (!hasCacheWrite1h) delete total.cacheWrite1h;
  return total;
}

export function isFailedRun(run: AgentRun): boolean {
  return run.status === "failed" || run.status === "aborted";
}
