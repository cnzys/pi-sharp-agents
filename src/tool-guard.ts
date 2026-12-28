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
	'{"subagent_arr":[{"mode":"create","label":"<task title>","agent_type":"<exact enabled agent_type>","model":"<exact provider/modelId from the current catalog>","thinking":"<thinking from that same catalog record>","prompt":"<task instructions>"}]}';
const RESUME_SHAPE =
	'{"subagent_arr":[{"mode":"resume","label":"<new task title>","resume":"<real agent_id from an earlier run>","prompt":"<new instructions>"}]}';

export type AgentSchemaFailureMode = "create" | "resume" | "mixed" | "unknown";

export interface AgentSchemaFailureSummary {
	/** Short, non-reversible hash prefix of the raw arguments and error text. */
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

/** Stable stringify with sorted object keys so the signature ignores property insertion order. */
function stableStringify(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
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
		.filter((part): part is { type?: unknown; text?: unknown } => Boolean(part) && typeof part === "object")
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

function extractSchemaErrorText(result: unknown): string | undefined {
	const text = resultText(result);
	return text.startsWith(SCHEMA_VALIDATION_PREFIX) ? text : undefined;
}

function parseMissingFields(errorText: string): string[] {
	const validationSection = errorText.split(/\r?\n\s*\r?\nReceived arguments:/, 1)[0] ?? errorText;
	const fields: string[] = [];
	const seen = new Set<string>();
	for (const line of validationSection.split(/\r?\n/)) {
		const match = /^\s*-\s+([^:]+):\s*(.+?)\s*$/.exec(line);
		if (!match) continue;
		const path = match[1]!.trim();
		const message = match[2]!;
		if (!/missing|required/i.test(message)) continue;
		const requiredProperty = /required property ['"]([^'"]+)['"]/i.exec(message)?.[1];
		const segments = path.split(".").filter(Boolean);
		const lastSegment = segments.at(-1);
		const field = requiredProperty ??
			(lastSegment && /^\d+$/.test(lastSegment) ? path : lastSegment) ??
			path;
		if (!field || seen.has(field)) continue;
		seen.add(field);
		fields.push(field);
	}
	return fields;
}

function parseMode(rawArgs: unknown): AgentSchemaFailureMode {
	if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return "unknown";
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
		`Agent schema validation failed ${correction.repeats} times in a row for the same arguments. Validation failed before execution, so nothing ran and no task was started.`,
	];
	if (correction.mode === "create" || correction.mode === "resume") {
		lines.push(`Current mode: ${correction.mode}.`);
	} else if (correction.mode === "mixed") {
		lines.push("Current modes: mixed create and resume items.");
	} else {
		lines.push("Current mode: unknown (could not be reliably parsed).");
	}
	if (correction.missingFields.length > 0) {
		lines.push(`Missing required fields: ${correction.missingFields.join(", ")}.`);
	} else {
		lines.push("Could not reliably parse the missing fields from the validation errors.");
	}
	lines.push(
		'Fix the arguments according to the validation errors and "Received arguments" above, then send one corrected Agent call. Do not resend the identical arguments unchanged; never invent agent_type, model, thinking, or agent_id.',
	);
	if (correction.mode === "create") {
		lines.push(`Minimal create shape (all 6 fields required; omit resume): ${CREATE_SHAPE}`);
	} else if (correction.mode === "resume") {
		lines.push(`Minimal resume shape (all 4 fields required): ${RESUME_SHAPE}`);
	} else {
		lines.push(
			`Minimal create shape (all 6 fields required; omit resume): ${CREATE_SHAPE}`,
			`Minimal resume shape (all 4 fields required): ${RESUME_SHAPE}`,
		);
	}
	return lines.join("\n");
}

/**
 * Session-scoped guard for Agent schema validation failures.
 *
 * Pi skips `tool_call`/`tool_result` and never runs `execute()` for invalid arguments, so schema
 * failures are observed through `tool_execution_start` (raw arguments) and `tool_execution_end`
 * (error result). When the same failure signature repeats consecutively, one correction message
 * is appended on the next `context` hook; the guard never retries, executes, or rewrites arguments.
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
		// Native schema validation fails before execute(), so Pi omits durationMs; executed errors carry it.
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
			this.pendingCorrection = { mode, missingFields, repeats: this.repeatCount };
		} else if (this.repeatCount === 2 && !this.correctionInjectedForStreak) {
			this.pendingCorrection = { mode, missingFields, repeats: this.repeatCount };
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
			...(this.lastFailure ? { lastFailure: { ...this.lastFailure, missingFields: [...this.lastFailure.missingFields] } } : {}),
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
