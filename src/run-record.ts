import type { Usage } from "@earendil-works/pi-ai";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES } from "./constants.ts";
import type { AgentRecord, AgentRun, FailureKind, ThinkingLevel } from "./types.ts";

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

export function createFailureRun(input: FailureRunInput, kind: FailureKind, message: string): AgentRun {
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

function truncateEvidence(text: string, maxBytes: number, maxLines: number): string {
	const result = truncateHead(text, { maxBytes, maxLines });
	return result.truncated
		? `${result.content}\n[... ${result.totalBytes - result.outputBytes} bytes omitted; full details are in the run record ...]`
		: text;
}

// Timeout guidance for the main agent. A timeout usually means the worker ran out of wall-clock
// budget, not that the task failed, so the model needs explicit recovery instructions. It is kept
// out of run.error.message so persisted diagnostics stay a single stable sentence.
const TIMEOUT_RESUME_RECOVERY =
	"recovery: This run can be resumed: prefer mode=resume with the real agent_id shown above, a new label, and a self-contained prompt telling the original agent to continue from its existing context, partial results, and file changes. A resume is a new run under the same execution.task_timeout_sec limit and does not bypass the timeout; the extension never retries automatically. Do not resume mechanically: if timeouts repeat without substantive progress, or evidence shows the task needs splitting, a blocked tool or environment, or an unsuitable configuration, adjust accordingly (split the task, unblock it, or change execution.task_timeout_sec in config.toml after all queued and running tasks finish, then /reload). A timeout alone is not evidence of insufficient model capability. If resume is rejected (for example resume_unavailable), start mode=create with a complete handoff and never invent an agent_id.";

const TIMEOUT_CREATE_RECOVERY =
	"recovery: This run has no resumable persistent child session (the session file or a real agent_id is missing), so it cannot be resumed; start mode=create with a complete handoff covering the partial results, evidence, and file changes available for this run, and never invent an agent_id. A timeout alone is not evidence of insufficient model capability; if the same task times out again, split it or change execution.task_timeout_sec in config.toml after all queued and running tasks finish, then /reload. The extension never retries automatically.";

export function getFailureEvidence(run: AgentRun): string {
	const evidence: string[] = [];
	if (run.error) {
		evidence.push(`${run.error.kind}: ${truncateEvidence(run.error.message, 4000, 80)}`);
		if (run.error.stopReason) evidence.push(`stopReason: ${run.error.stopReason}`);
		if (run.error.signal) evidence.push(`signal: ${run.error.signal}`);
		if (run.error.diagnosticPath) evidence.push(`diagnostics: ${run.error.diagnosticPath}`);
		if (run.error.stderr?.trim()) {
			evidence.push(`stderr:\n${truncateEvidence(run.error.stderr.trim(), 12 * 1024, 300)}`);
		}
		// Recovery guidance goes before partial output so a long partial output cannot truncate it away.
		if (run.error.kind === "timeout") {
			evidence.push(run.sessionFile && run.agentId ? TIMEOUT_RESUME_RECOVERY : TIMEOUT_CREATE_RECOVERY);
		}
	}
	if (run.output.trim()) evidence.push(`partial output:\n${truncateEvidence(run.output.trim(), 24 * 1024, 1000)}`);
	return evidence.join("\n\n") || "(no output)";
}

export function formatRunForModel(run: AgentRun): string {
	const header = [
		`### ${run.label} · ${run.status}`,
		`agent_id: ${run.agentId || "(not created)"}`,
		`run_index: ${run.runIndex}`,
		`agent_type: ${run.agentType}`,
		`model: ${run.requestedModel}`,
		`thinking: ${run.requestedThinking}`,
		...(run.outputPath ? [`output_file: ${run.outputPath}`] : []),
	].join("\n");
	const body = run.status === "completed" ? run.output.trim() || "(no output)" : getFailureEvidence(run);
	const location = run.diagnosticPath ?? run.error?.diagnosticPath;
	const noticeTarget = run.outputPath
		? ` Full output file: ${run.outputPath}${location ? `; Diagnostics: ${location}` : ""}`
		: location
			? ` Diagnostics: ${location}`
			: " Full output is preserved in the run record.";
	const omittedDigits = String(Buffer.byteLength(body, "utf8")).length;
	const maxNoticeBytes = Buffer.byteLength(`\n\n[Output truncated. ${"9".repeat(omittedDigits)} bytes omitted.${noticeTarget}]`, "utf8");
	const truncation = truncateHead(body, {
		maxBytes: Math.max(0, OUTPUT_MAX_BYTES - Buffer.byteLength(header, "utf8") - 2 - maxNoticeBytes),
		maxLines: OUTPUT_MAX_LINES - 12,
	});
	const notice = truncation.truncated
		? `\n\n[Output truncated. ${truncation.totalBytes - truncation.outputBytes} bytes omitted.${noticeTarget}]`
		: "";
	return `${header}\n\n${truncation.content}${notice}`;
}

function addOptional(target: number, value: number | undefined): number {
	return target + (typeof value === "number" && Number.isFinite(value) ? value : 0);
}

/** Aggregate consumptive usage only. Context snapshots remain per run in details. */
export function aggregateUsage(runs: AgentRun[]): Usage | undefined {
	const usages = runs.map((run) => run.usage).filter((usage): usage is Usage => Boolean(usage));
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
		total.cacheWrite1h = addOptional(total.cacheWrite1h ?? 0, usage.cacheWrite1h);
	}
	if (!hasReasoning) delete total.reasoning;
	if (!hasImageOutput) delete total.imageOutput;
	if (!hasCacheWrite1h) delete total.cacheWrite1h;
	return total;
}

export function isFailedRun(run: AgentRun): boolean {
	return run.status === "failed" || run.status === "aborted";
}
