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
	ConfigSnapshot,
	ExecutionRequest,
	FailureKind,
	ModelPoolEntry,
	ModelRuntimeEntry,
	NewTaskInput,
} from "./types.ts";

const TaskItem = Type.Object(
	{
		label: Type.String({
			description: "Required concise task title in the user's language; not a model, thinking level, agent_type, or model-pool combination label",
			minLength: 1,
			maxLength: 80,
		}),
		agent_type: Type.String({ description: "Exact enabled agent type. No implicit fallback." }),
		prompt: Type.String({ description: "Self-contained delegated task" }),
		model: Type.String({ description: "Exact provider/modelId from the injected catalog" }),
		thinking: StringEnum(THINKING_LEVELS, { description: "Explicit reasoning level" }),
	},
	{ additionalProperties: false },
);

export const AgentParams = Type.Object(
	{
		subagent_arr: Type.Optional(
			Type.Array(TaskItem, {
				minItems: 1,
				maxItems: MAX_TASKS_PER_CALL,
				description: "One task or multiple independent tasks executed through the shared concurrency pool",
			}),
		),
		resume: Type.Optional(Type.String({ description: "Existing agent ID visible in this parent branch" })),
		prompt: Type.Optional(Type.String({ description: "New instructions for this resume run" })),
		label: Type.Optional(
			Type.String({
				description: "Required for resume: a new concise title for this run, generated from the current task in the user's language; trimmed length must be 1-80 characters",
				minLength: 1,
			}),
		),
	},
	{ additionalProperties: false },
);

export interface AgentToolRuntime {
	pi: ExtensionAPI;
	records: RecordStore;
	manager: ExecutionManager;
	getConfig(): ConfigSnapshot | undefined;
	getConfigError(): string | undefined;
	getRegistry(): AgentRegistry;
	getModelPoolEntries(): Record<string, ModelPoolEntry>;
}

interface PreparedTask {
	index: number;
	request: ExecutionRequest;
}

function failureInput(task: NewTaskInput) {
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

function validateResumeLabel(label: string | undefined): { label?: string; error?: string } {
	if (typeof label !== "string" || !label.trim()) {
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

function validateTaskShape(tasks: NewTaskInput[], config: ConfigSnapshot): string | undefined {
	if (tasks.length === 0 || tasks.length > Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)) {
		return `Task count must be between 1 and ${Math.min(MAX_TASKS_PER_CALL, config.execution.maxTasksPerCall)}`;
	}
	const labels = new Set<string>();
	for (const [index, task] of tasks.entries()) {
		const label = task.label?.trim() ?? "";
		if (!label) return `Task label is required at task ${index + 1}; provide a non-empty task title in the user's language`;
		if (label.length > 80 || /[\r\n\0]/.test(label)) {
			return `Invalid task label at task ${index + 1}: use a single-line title of at most 80 characters`;
		}
		if (labels.has(label)) {
			return `Duplicate task label: ${label}. Each task in one subagent_arr must have a distinct title.`;
		}
		labels.add(label);
		if (!task.agent_type?.trim()) return `agent_type is required at task ${index + 1}`;
		if (!task.prompt?.trim()) return `prompt is required for ${label}`;
		if (!task.model?.trim()) return `model is required for ${label}`;
		if (!THINKING_LEVELS.includes(task.thinking)) return `thinking is required for ${label}`;
	}
	return undefined;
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
	if (!resolved.entry) {
		return { kind: "model_unavailable", message: resolved.error ?? `Model is not available: ${model}` };
	}
	if (!resolved.entry.thinkingLevels.includes(thinking)) {
		return {
			kind: "unsupported_thinking",
			message: `${model} does not support thinking=${thinking}; Pi supports: ${resolved.entry.thinkingLevels.join(", ")}`,
		};
	}
	return { entry: resolved.entry };
}

function progressText(mode: "create" | "resume", results: Array<AgentRun | undefined>): string {
	const present = results.filter((run): run is AgentRun => Boolean(run));
	const completed = present.filter((run) => run.status === "completed").length;
	const failed = present.filter(isFailedRun).length;
	const running = present.filter((run) => run.status === "running").length;
	const queued = present.filter((run) => run.status === "queued").length;
	return `Agent ${mode}: ${completed + failed}/${results.length} finished, ${running} running, ${queued} queued`;
}

function makeResult(
	mode: "create" | "resume",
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
			"Delegate one task or independent parallel tasks with explicit agent_type, exact provider/modelId and thinking level. " +
			"Every new task and resume run requires a concise task-specific label in the user's language; labels are titles, not model-pool combination identifiers. " +
			"Multiple tasks may use the same model and thinking level when their task labels are distinct. " +
			"Use subagent_arr to create agents, or resume plus prompt plus a newly generated label to continue one completed agent. " +
			"No automatic replacement of a requested model or thinking level, direct chat, steering, or JavaScript workflow orchestration.",
		promptSnippet: "Delegate isolated tasks or resume agents with explicit per-run titles, agent types, and exact model configurations",
		parameters: AgentParams,
		executionMode: "parallel",

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = rawParams as AgentToolInput;
			const hasCreate = params.subagent_arr !== undefined;
			const hasResume = params.resume !== undefined;
			const mode = hasResume ? "resume" : "create";
			const agentId = params.resume?.trim() ?? "";
			const prompt = params.prompt?.trim() ?? "";
			const validatedLabel = validateResumeLabel(params.label);
			const resumeFailureInput = (label = validatedLabel.label ?? "(missing task label)") =>
				resumeRunInput(agentId, prompt, label, runtime.records?.get(agentId));
			if (hasCreate === hasResume) {
				const run = createFailureRun(
					hasResume
						? resumeFailureInput()
						: {
								kind: "create",
								label: "invalid-request",
								agentType: "unknown",
								model: "unknown",
								thinking: "off",
								prompt,
							},
					"invalid_request",
					"Provide exactly one mode: subagent_arr, or resume plus a non-empty prompt and label",
				);
				return makeResult(mode, [run], true);
			}
			if (hasResume && validatedLabel.error) {
				return makeResult("resume", [createFailureRun(resumeFailureInput(), "invalid_request", validatedLabel.error)], true);
			}
			if (hasResume && !prompt) {
				return makeResult(
					"resume",
					[createFailureRun(resumeFailureInput(), "invalid_request", "Provide a non-empty prompt for resume")],
					true,
				);
			}
			if (process.env[SUBAGENT_ENV] === "1") {
				const tasks = params.subagent_arr ?? [
					{ label: hasResume ? params.resume || "resume" : "invalid-request", agent_type: "unknown", prompt: params.prompt ?? "", model: "unknown", thinking: "off" as const },
				];
				const results = tasks.map((task) =>
					createFailureRun(
						hasResume
							? {
									kind: "resume",
									...(params.resume ? { agentId: params.resume } : {}),
									label: validatedLabel.label!,
									agentType: "unknown",
									model: "unknown",
									thinking: "off",
									prompt: params.prompt ?? "",
							}
							: failureInput(task),
						"nested_delegation",
						"Subagents cannot delegate to other subagents; return the requested follow-up to the parent agent",
					),
				);
				return makeResult(hasResume ? "resume" : "create", results, true);
			}
			const config = runtime.getConfig();
			const configError = runtime.getConfigError();
			if (!config || configError) {
				if (mode === "resume") {
					const input = resumeFailureInput();
					return makeResult("resume", [createFailureRun(input, "configuration_error", configError ?? "Configuration is not initialized")], true);
				}
				const tasks = params.subagent_arr ?? [
					{ label: "invalid-request", agent_type: "unknown", prompt: params.prompt ?? "", model: "unknown", thinking: "off" as const },
				];
				const results = tasks.map((task) =>
					createFailureRun(failureInput(task), "configuration_error", configError ?? "Configuration is not initialized"),
				);
				return makeResult(mode, results, true);
			}
			if (mode === "resume") {
				const result = await executeResume(params, config, ctx, runtime, signal, onUpdate);
				return result;
			}
			return executeCreate(params.subagent_arr ?? [], config, ctx, runtime, signal, onUpdate);
		},

		renderCall(args, theme) {
			return renderAgentCall(args as AgentToolInput, theme);
		},

		renderResult(result, options, theme, context) {
			return renderAgentResult(result, options, theme, context);
		},
	});
}

async function executeCreate(
	tasks: NewTaskInput[],
	config: ConfigSnapshot,
	ctx: ExtensionToolContext,
	runtime: AgentToolRuntime,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<AgentToolDetails>) => void) | undefined,
): Promise<AgentToolResult<AgentToolDetails>> {
	const shapeError = validateTaskShape(tasks, config);
	if (shapeError) {
		const failures = tasks.length > 0
			? tasks.map((task) => createFailureRun(failureInput(task), "invalid_request", shapeError))
			: [
					createFailureRun(
						{
							kind: "create",
							label: "invalid-request",
							agentType: "unknown",
							model: "unknown",
							thinking: "off",
							prompt: "",
						},
						"invalid_request",
						shapeError,
					),
				];
		return makeResult("create", failures, true);
	}
	const registry = runtime.getRegistry();
	const results: Array<AgentRun | undefined> = new Array(tasks.length);
	const candidates: Array<{ index: number; task: NewTaskInput; definition: AgentDefinition; entry: ModelRuntimeEntry }> = [];
	for (const [index, task] of tasks.entries()) {
		const definition = registry.agents.get(task.agent_type);
		if (!definition) {
			results[index] = createFailureRun(
				failureInput(task),
				"unknown_agent",
				`Unknown agent_type: ${task.agent_type}. Available: ${[...registry.agents.keys()].join(", ") || "none"}`,
			);
			continue;
		}
		if (!isEnabled(config, task.agent_type)) {
			results[index] = createFailureRun(
				failureInput(task),
				"agent_disabled",
				`agent_type ${task.agent_type} is disabled. Use /scoped-agents and then /reload.`,
			);
			continue;
		}
		const resolved = resolveTaskModel(ctx, task.model, task.thinking, runtime.getModelPoolEntries());
		if (!resolved.entry) {
			results[index] = createFailureRun(
				failureInput(task),
				resolved.kind ?? "model_unavailable",
				resolved.message ?? "Model validation failed",
			);
			continue;
		}
		candidates.push({ index, task, definition, entry: resolved.entry });
	}

	const denied = await confirmProjectAgents(ctx, config, candidates.map((candidate) => candidate.definition));
	if (denied) {
		for (const candidate of candidates) {
			if (candidate.definition.source === "project") {
				results[candidate.index] = createFailureRun(
					failureInput(candidate.task),
					"project_agent_denied",
					denied,
				);
			}
		}
	}

	const prepared: PreparedTask[] = [];
	const indices = new Map<string, number>();
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	for (const candidate of candidates) {
		if (results[candidate.index]) continue;
		try {
			const record = runtime.records.sessions.createRecord({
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
			runtime.records.register(record, runtime.pi);
			const run = createRun(record, "create", candidate.task.prompt.trim());
			results[candidate.index] = run;
			indices.set(record.id, candidate.index);
			prepared.push({
				index: candidate.index,
				request: {
					record,
					run,
					prompt: candidate.task.prompt.trim(),
					extensions: [...config.subagentExtensions],
					timeoutSec: config.execution.taskTimeoutSec,
					onUpdate: (updated) => {
						results[candidate.index] = updated;
						emitUpdate();
					},
				},
			});
		} catch (error) {
			results[candidate.index] = createFailureRun(
				failureInput(candidate.task),
				"unknown_failure",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	const emitUpdate = () => {
		const present = results.filter((run): run is AgentRun => Boolean(run));
		onUpdate?.(makeResult("create", present, false));
	};
	emitUpdate();
	if (prepared.length > 0) {
		const runs = await runtime.manager.runBatch(prepared.map((item) => item.request), signal);
		for (const run of runs) {
			const index = indices.get(run.agentId);
			if (index !== undefined) results[index] = run;
		}
	}
	return makeResult("create", results.filter((run): run is AgentRun => Boolean(run)), true);
}

async function executeResume(
	params: AgentToolInput,
	config: ConfigSnapshot,
	ctx: ExtensionToolContext,
	runtime: AgentToolRuntime,
	signal: AbortSignal | undefined,
	onUpdate: ((result: AgentToolResult<AgentToolDetails>) => void) | undefined,
): Promise<AgentToolResult<AgentToolDetails>> {
	const agentId = params.resume?.trim() ?? "";
	const prompt = params.prompt?.trim() ?? "";
	const label = params.label!.trim();
	const existing = runtime.records.get(agentId);
	const baseInput = resumeRunInput(agentId, prompt, label, existing);
	const fail = (kind: FailureKind, message: string) =>
		makeResult("resume", [createFailureRun(baseInput, kind, message)], true);
	if (!existing) return fail("unknown_resume", `Unknown or invisible agent ID: ${agentId}`);
	if (runtime.manager.isAgentBusy(agentId) || ["queued", "running"].includes(existing.runs.at(-1)?.status ?? "")) {
		return fail("resume_busy", `Agent ${agentId} is still running`);
	}
	if (existing.runs.length === 0 || !existing.sessionFile || !fs.existsSync(existing.sessionFile)) {
		return fail("resume_unavailable", "The persisted child session is missing");
	}
	try {
		if (!fs.statSync(existing.snapshotPath).isFile()) throw new Error("not a file");
		if (fs.readFileSync(existing.snapshotPath, "utf8") !== existing.agentSnapshot.systemPrompt) {
			return fail("resume_unavailable", "The immutable prompt snapshot changed or is corrupt");
		}
	} catch {
		return fail("resume_unavailable", "The immutable prompt snapshot is missing");
	}
	try {
		runtime.records.sessions.ensureSubagentRestrictions(existing);
	} catch (error) {
		return fail("resume_unavailable", error instanceof Error ? error.message : String(error));
	}
	if (!isEnabled(config, existing.agentType)) {
		return fail("agent_disabled", `agent_type ${existing.agentType} is disabled. Use /scoped-agents and then /reload.`);
	}
	const resolved = resolveTaskModel(
		ctx,
		existing.requestedModel,
		existing.requestedThinking,
		runtime.getModelPoolEntries(),
		false,
	);
	if (!resolved.entry) return fail(resolved.kind ?? "model_unavailable", resolved.message ?? "Model validation failed");
	if (path.resolve(existing.cwd) !== path.resolve(ctx.cwd)) {
		return fail("resume_unavailable", `Working directory differs from the original run: ${existing.cwd}`);
	}
	try {
		if (!fs.statSync(existing.cwd).isDirectory()) throw new Error("not a directory");
	} catch {
		return fail("resume_unavailable", `Working directory is no longer valid: ${existing.cwd}`);
	}
	if (existing.projectTrusted && !ctx.isProjectTrusted()) {
		return fail("project_agent_denied", "The original run required project trust, which is no longer active");
	}
	const denied = await confirmProjectAgents(ctx, config, [
		{
			...existing.agentSnapshot,
			ignoredDirectives: [],
		},
	]);
	if (denied) return fail("project_agent_denied", denied);

	let record = existing;
	let forkFromSessionFile: string | undefined;
	if (existing.ownerParentSessionId !== ctx.sessionManager.getSessionId()) {
		try {
			forkFromSessionFile = existing.sessionFile;
			record = runtime.records.cloneForParent(existing, ctx, runtime.pi);
		} catch (error) {
			return fail("resume_unavailable", error instanceof Error ? error.message : String(error));
		}
	}
	// Model and thinking stay frozen; the runtime context window is refreshed
	// so this run's context percentage uses the current model metadata.
	record.contextWindow = resolved.entry.contextWindow;
	const run = createRun(record, "resume", prompt, label);
	const request: ExecutionRequest = {
		record,
		run,
		prompt,
		extensions: [...config.subagentExtensions],
		...(forkFromSessionFile ? { forkFromSessionFile } : {}),
		timeoutSec: config.execution.taskTimeoutSec,
		onUpdate: (updated) => {
			onUpdate?.(makeResult("resume", [updated], false));
		},
	};
	onUpdate?.(makeResult("resume", [run], false));
	const [result] = await runtime.manager.runBatch([request], signal);
	return makeResult("resume", [result ?? run], true);
}
