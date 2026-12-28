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
import { MAX_TASKS_PER_CALL, SUBAGENT_ENV, THINKING_LEVELS } from "./constants.ts";
import type { ExecutionManager } from "./execution-manager.ts";
import type { RecordStore } from "./record-store.ts";
import { renderAgentCall, renderAgentResult, type AgentRendererState } from "./renderer.ts";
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
			description: "Exact literal \"create\" (case-sensitive).",
		}),
		label: Type.String({
			description: "Task title in the user's language: single-line, 1-80 chars, unique in this batch.",
			minLength: 1,
			maxLength: 80,
		}),
		agent_type: Type.String({ description: "Exact enabled agent name from ## 当前启用的 Agent." }),
		model: Type.String({ description: "Exact provider/modelId from one ## 当前可用模型（委派候选） record." }),
		thinking: StringEnum(THINKING_LEVELS, { description: "Exact thinking= value from the same record that supplied model." }),
		prompt: Type.String({ description: "Self-contained task instructions: goal, scope, and acceptance criteria." }),
	},
	{ additionalProperties: false },
);

const ResumeTaskItem = Type.Object(
	{
		mode: Type.Literal("resume", {
			description: "Exact literal \"resume\" (case-sensitive).",
		}),
		label: Type.String({
			description: "New title for this run: single-line, 1-80 chars after trim, unique in this batch.",
			minLength: 1,
		}),
		resume: Type.String({ description: "Real existing agent_id from an earlier visible run; never invent an ID." }),
		prompt: Type.String({ description: "New instructions; agent_type, model, and thinking are inherited." }),
	},
	{ additionalProperties: false },
);

const TaskItem = Type.Union([CreateTaskItem, ResumeTaskItem]);

export const AgentParams = Type.Object(
	{
		subagent_arr: Type.Array(TaskItem, {
			minItems: 1,
			maxItems: MAX_TASKS_PER_CALL,
			description: "Required ordered array of 1-8 tasks; create and resume items may be mixed; one call is one batch sharing one concurrency pool.",
		}),
	},
	{ additionalProperties: false },
);

export interface AgentToolRuntime {
	pi: ExtensionAPI;
	/**
	 * Session-scoped state: created or rebuilt by initialize() in session_start, absent at load time.
	 * index.ts exposes live values through getters; callers must tolerate undefined.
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

const CREATE_FIELDS = ["mode", "label", "agent_type", "prompt", "model", "thinking"] as const;
const RESUME_FIELDS = ["mode", "label", "resume", "prompt"] as const;
const CREATE_SHAPE = "{ mode: create, label, agent_type, model, thinking, prompt }";
const CREATE_SHAPE_HINT = `Use the complete create shape ${CREATE_SHAPE} and omit resume.`;
const RESUME_OR_CREATE_HINT = `Resume with the real agent_id returned by an earlier visible run, or use mode=create with ${CREATE_SHAPE}; never invent an ID.`;
const CREATE_MODEL_RECOVERY = "Copy model and thinking from the same single record of the current ## 当前可用模型（委派候选） catalog: model must equal that record's model= value and thinking must equal that record's thinking= value exactly; never take either from the runtime base model catalog or from thinking_supported.";
const RESUME_MODEL_RECOVERY = "Resume inherits the original model and thinking and cannot override them; this failure usually comes from runtime model availability or scoped models changes. Restore model availability/scope, or start a full mode=create with a self-contained handoff and an available model from the current catalog.";
const RESUME_UNRECOVERABLE_HINT = "If this resume is not recoverable as-is and you need different model, configuration, working directory, or prompt snapshot settings, start a full mode=create with a self-contained handoff; never invent a resume ID.";

function disabledAgentMessage(agentType: string): string {
	return `agent_type ${agentType} is disabled in the current session. Choose an exact enabled agent_type from the current ## 当前启用的 Agent directory instead. Only the user can change the enabled agent list in config.toml (scoped_agents.enabled); disk changes require /reload to take effect, and /reload cancels all active and queued tasks, so it must wait until all tasks finish.`;
}

/** Applies the selected task whitelist and removes empty or non-string allowed fields before Pi coercion. */
export function prepareAgentArguments(args: unknown): AgentToolInput {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args as AgentToolInput;
	const input = args as Record<string, unknown>;
	if (!Array.isArray(input.subagent_arr)) return input as unknown as AgentToolInput;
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
			// Pi coerces null and scalar values to strings; omit every non-string so required-field validation rejects it.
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
			validatedLabel.label ?? "(missing task label)",
			records?.get(agentId),
		);
	}
	return {
		kind: "create" as const,
		label: task.label?.trim() || "(missing task label)",
		agentType: task.agent_type || "unknown",
		model: task.model || "unknown",
		thinking: task.thinking,
		prompt: task.prompt ?? "",
	};
}

function resumeRunInput(agentId: string, prompt: string, label: string, existing: AgentRecord | undefined) {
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

function validateResumeLabel(label: string): { label?: string; error?: string } {
	if (!label.trim()) {
		return { error: "Resume label is required; provide a non-empty title for this run in the user's language" };
	}
	const normalized = label.trim();
	if (normalized.length > 80 || /[\r\n\0]/.test(label)) {
		return { error: "Invalid resume label: use a single-line title of at most 80 characters" };
	}
	return { label: normalized };
}

function isEnabled(config: ConfigSnapshot, agentType: string): boolean {
	return config.scopedAgents === undefined || config.scopedAgents.includes(agentType);
}

function validateTaskShapes(tasks: TaskInput[], config: ConfigSnapshot): Array<string | undefined> {
	const errors: Array<string | undefined> = new Array(tasks.length);
	if (tasks.length > Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)) {
		const error = `Task count must be between 1 and ${Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)}`;
		return tasks.map(() => error);
	}
	const labels = new Map<number, string>();
	for (const [index, task] of tasks.entries()) {
		if (isResumeTask(task)) {
			const validated = validateResumeLabel(task.label);
			if (validated.error) errors[index] = validated.error;
			else if (validated.label) labels.set(index, validated.label);
			if (!task.resume.trim()) errors[index] ||= `resume is required at task ${index + 1}. ${RESUME_OR_CREATE_HINT}`;
			if (!task.prompt.trim()) errors[index] ||= `prompt is required for ${validated.label ?? `task ${index + 1}`}`;
			continue;
		}
		const label = task.label.trim();
		const missing: string[] = [];
		if (!label) missing.push("label");
		else if (/[\r\n\0]/.test(label)) {
			errors[index] = `Invalid task label at task ${index + 1}: use a single-line title of at most 80 characters. ${CREATE_SHAPE_HINT}`;
		} else labels.set(index, label);
		if (!task.agent_type.trim()) missing.push("agent_type");
		if (!task.prompt.trim()) missing.push("prompt");
		if (!task.model.trim()) missing.push("model");
		if (missing.length > 0) {
			const labelError = missing.includes("label")
				? `Task label is required at task ${index + 1}; provide a non-empty task title in the user's language. `
				: "";
			errors[index] ||= `${labelError}Missing required create field(s) at task ${index + 1}: ${missing.join(", ")}. ${CREATE_SHAPE_HINT}`;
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
			errors[index] ||= `Duplicate task label: ${label}. Each task in one subagent_arr must have a distinct title.`;
		}
	}
	return errors;
}

async function confirmProjectAgents(
	ctx: ExtensionToolContext,
	config: ConfigSnapshot,
	definitions: AgentDefinition[],
): Promise<string | undefined> {
	const projectAgents = definitions.filter((definition) => definition.source === "project");
	if (projectAgents.length === 0) return undefined;
	if (!ctx.isProjectTrusted()) return "Project-local agents require an active trusted-project context";
	if (!config.execution.confirmProjectAgents) return undefined;
	if (!ctx.hasUI) return "Project-local agents require confirmation, but this mode cannot display a confirmation";
	const sources = projectAgents
		.map((definition) => `- ${definition.name}: ${definition.filePath}`)
		.filter((line, index, lines) => lines.indexOf(line) === index)
		.join("\n");
	const approved = await ctx.ui.confirm(
		"Run project-local agents?",
		`${sources}\n\nThese definitions are controlled by the repository. Continue only if you trust them.`,
	);
	return approved ? undefined : "The user did not approve the project-local agent";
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
	const modelRecovery = respectModelPool ? CREATE_MODEL_RECOVERY : RESUME_MODEL_RECOVERY;
	if (!resolved.entry) {
		if (respectModelPool) {
			const runtime = resolveRuntimeModel(ctx, model);
			if (runtime.entry && !runtime.entry.thinkingLevels.includes(thinking)) {
				return {
					kind: "unsupported_thinking",
					message: `${model} does not support thinking=${thinking}; Pi supports: ${runtime.entry.thinkingLevels.join(", ")}. ${modelRecovery}`,
				};
			}
		}
		return { kind: "model_unavailable", message: `${resolved.error ?? `Model is not available: ${model}`} ${modelRecovery}` };
	}
	if (!resolved.entry.thinkingLevels.includes(thinking)) {
		return {
			kind: "unsupported_thinking",
			message: `${model} does not support thinking=${thinking}; Pi supports: ${resolved.entry.thinkingLevels.join(", ")}. ${modelRecovery}`,
		};
	}
	return { entry: resolved.entry };
}

function progressText(mode: AgentToolMode, results: Array<AgentRun | undefined>): string {
	const present = results.filter((run): run is AgentRun => Boolean(run));
	const completed = present.filter((run) => run.status === "completed").length;
	const failed = present.filter(isFailedRun).length;
	const running = present.filter((run) => run.status === "running").length;
	const queued = present.filter((run) => run.status === "queued").length;
	return `Agent ${mode}: ${completed + failed}/${results.length} finished, ${running} running, ${queued} queued`;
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
		description:
			"Delegate tasks to persistent subagent processes. One call is one batch: items run in order and results return as one list sharing one concurrency pool.\n" +
			"subagent_arr: required array of 1-8 items; each item is exactly one shape.\n" +
			"create — all 6 fields required:\n" +
			"  mode: \"create\"\n" +
			"  label: task title, single-line, 1-80 chars, unique in this batch\n" +
			"  agent_type: exact enabled name from ## 当前启用的 Agent\n" +
			"  model: exact provider/modelId from one ## 当前可用模型（委派候选） record\n" +
			"  thinking: that same record's thinking= value\n" +
			"  prompt: self-contained instructions (goal, scope, acceptance criteria)\n" +
			"resume — all 4 fields required:\n" +
			"  mode: \"resume\"\n" +
			"  label: new title for this run, same rules\n" +
			"  resume: real agent_id from an earlier visible run\n" +
			"  prompt: new instructions\n" +
			"Rules: an item accepts only its own shape's fields; never mix fields across modes; resume inherits agent_type, model, and thinking; never invent an agent_id.\n" +
			"Minimal create: {\"subagent_arr\":[{\"mode\":\"create\",\"label\":\"梳理认证模块\",\"agent_type\":\"explore\",\"model\":\"provider-a/small-model\",\"thinking\":\"low\",\"prompt\":\"只读调查认证模块，返回入口函数与调用关系。\"}]}\n" +
			"Minimal resume: {\"subagent_arr\":[{\"mode\":\"resume\",\"label\":\"修复登录接口类型错误\",\"resume\":\"<real agent_id>\",\"prompt\":\"继续修复登录接口。\"}]}\n" +
			"Errors: \"Validation failed\" means no task ran; fix the item against Received arguments and resend, never resend unchanged. An item-level preflight failure fails only that item; other valid items still run. Unlike item-level failures, a batch larger than the configured max_tasks_per_call is rejected as a whole. Each returned error message states its fix.",
		promptSnippet: "Agent accepts only subagent_arr: create={mode:create,label,agent_type,model,thinking,prompt}; resume={mode:resume,label,resume,prompt} with a real agent_id, never an invented ID",
		parameters: AgentParams,
		executionMode: "parallel",
		prepareArguments: prepareAgentArguments,

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = prepareAgentArguments(rawParams);
			const tasks = params.subagent_arr;
			const mode = taskMode(tasks);
			// Read live session state on each call (the tool is registered at load time; state is assigned after session_start)
			const records = runtime.records;
			const manager = runtime.manager;
			if (process.env[SUBAGENT_ENV] === "1") {
				const results = tasks.map((task) =>
					createFailureRun(
						failureInput(task, records),
						"nested_delegation",
						"Subagents cannot delegate to other subagents; return the requested follow-up to the parent agent",
					),
				);
				return makeResult(mode, results, true);
			}
			const config = runtime.getConfig();
			const configError = runtime.getConfigError();
			if (!config || configError) {
				const results = tasks.map((task) =>
					createFailureRun(failureInput(task, records), "configuration_error", configError ?? "Configuration is not initialized"),
				);
				return makeResult(mode, results, true);
			}
			// Config is ready but session state is missing: initialize() failed, or the call happened before binding.
			if (!records || !manager) {
				const results = tasks.map((task) =>
					createFailureRun(
						failureInput(task, records),
						"configuration_error",
						"sharp-agents session state is not initialized yet; wait for session start to finish, then retry (if it persists, run /reload or check /sharp-agents diagnostics)",
					),
				);
				return makeResult(mode, results, true);
			}
			return executeBatch(tasks, config, ctx, runtime, records, manager, signal, onUpdate);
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
		if (task) results[index] = createFailureRun(failureInput(task, records), kind, message);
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
				const available = [...registry.agents.keys()].filter((name) => isEnabled(config, name)).sort().join(", ") || "none";
				fail(
					index,
					"unknown_agent",
					`Unknown agent_type: ${task.agent_type}. Choose an exact enabled agent_type from the current ## 当前启用的 Agent directory; do not invent agent types. Available: ${available}`,
				);
				continue;
			}
			if (!isEnabled(config, task.agent_type)) {
				fail(index, "agent_disabled", disabledAgentMessage(task.agent_type));
				continue;
			}
			const resolved = resolveTaskModel(ctx, task.model, task.thinking, runtime.getModelPoolEntries());
			if (!resolved.entry) {
				fail(index, resolved.kind ?? "model_unavailable", resolved.message ?? "Model validation failed");
				continue;
			}
			candidates.push({ kind: "create", index, task, definition, entry: resolved.entry });
			continue;
		}

		const agentId = task.resume.trim();
		if (resumedAgentIds.has(agentId)) {
			fail(index, "resume_busy", `Duplicate resume for agent ${agentId} in the same batch; resume each agent at most once per call`);
			continue;
		}
		resumedAgentIds.add(agentId);
		const existing = records.get(agentId);
		if (!existing) {
			fail(index, "unknown_resume", `Unknown or invisible agent ID: ${agentId}. ${RESUME_OR_CREATE_HINT}`);
			continue;
		}
		if (manager.isAgentBusy(agentId) || ["queued", "running"].includes(existing.runs.at(-1)?.status ?? "")) {
			fail(index, "resume_busy", `Agent ${agentId} is still running`);
			continue;
		}
		if (existing.runs.length === 0 || !existing.sessionFile || !fs.existsSync(existing.sessionFile)) {
			fail(index, "resume_unavailable", `The persisted child session is missing. ${RESUME_UNRECOVERABLE_HINT}`);
			continue;
		}
		try {
			if (!fs.statSync(existing.snapshotPath).isFile()) throw new Error("not a file");
			if (fs.readFileSync(existing.snapshotPath, "utf8") !== existing.agentSnapshot.systemPrompt) {
				fail(index, "resume_unavailable", `The immutable prompt snapshot changed or is corrupt. ${RESUME_UNRECOVERABLE_HINT}`);
				continue;
			}
		} catch {
			fail(index, "resume_unavailable", `The immutable prompt snapshot is missing. ${RESUME_UNRECOVERABLE_HINT}`);
			continue;
		}
		try {
			records.sessions.ensureSubagentRestrictions(existing);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			fail(index, "resume_unavailable", `${reason} ${RESUME_UNRECOVERABLE_HINT}`);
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
			fail(index, resolved.kind ?? "model_unavailable", resolved.message ?? "Model validation failed");
			continue;
		}
		if (path.resolve(existing.cwd) !== path.resolve(ctx.cwd)) {
			fail(index, "resume_unavailable", `Working directory differs from the original run: ${existing.cwd}. ${RESUME_UNRECOVERABLE_HINT}`);
			continue;
		}
		try {
			if (!fs.statSync(existing.cwd).isDirectory()) throw new Error("not a directory");
		} catch {
			fail(index, "resume_unavailable", `Working directory is no longer valid: ${existing.cwd}. ${RESUME_UNRECOVERABLE_HINT}`);
			continue;
		}
		if (existing.projectTrusted && !ctx.isProjectTrusted()) {
			fail(index, "project_agent_denied", "The original run required project trust, which is no longer active");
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

	const denied = await confirmProjectAgents(ctx, config, candidates.map((candidate) => candidate.definition));
	if (denied) {
		for (const candidate of candidates) {
			if (candidate.definition.source === "project") fail(candidate.index, "project_agent_denied", denied);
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
				if (candidate.existing.ownerParentSessionId !== ctx.sessionManager.getSessionId()) {
					forkFromSessionFile = candidate.existing.sessionFile;
					record = records.cloneForParent(candidate.existing, ctx, runtime.pi);
				}
				// Model and thinking stay frozen; the runtime context window is refreshed
				// so this run's context percentage uses the current model metadata.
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
		const runs = await manager.runBatch(prepared.map((item) => item.request), signal);
		for (const [batchIndex, run] of runs.entries()) {
			const item = prepared[batchIndex];
			if (item) results[item.index] = run;
		}
	}
	const finalResults = results.map((run, index) => {
		if (run) return run;
		const task = tasks[index]!;
		return createFailureRun(failureInput(task, records), "unknown_failure", "The task did not produce a result");
	});
	return makeResult(mode, finalResults, true);
}
