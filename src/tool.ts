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
	AgentRegistry,
	AgentRun,
	AgentToolDetails,
	AgentToolInput,
	CatalogEntry,
	ConfigSnapshot,
	ExecutionRequest,
	FailureKind,
	ModelInfo,
	NewTaskInput,
} from "./types.ts";

const TaskItem = Type.Object(
	{
		label: Type.Optional(
			Type.String({
				description: "For new delegation, copy the selected configuration label exactly from the injected catalog; defaults to task-<index>",
			}),
		),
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
	getModelInfos(): Record<string, ModelInfo>;
}

interface PreparedTask {
	index: number;
	request: ExecutionRequest;
}

function failureInput(task: NewTaskInput, index: number) {
	return {
		kind: "create" as const,
		label: task.label?.trim() || `task-${index + 1}`,
		agentType: task.agent_type || "unknown",
		model: task.model || "unknown",
		thinking: task.thinking,
		prompt: task.prompt ?? "",
	};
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
		const label = task.label?.trim() || `task-${index + 1}`;
		if (!label || label.length > 80 || /[\r\n\0]/.test(label)) return `Invalid label at task ${index + 1}`;
		if (labels.has(label)) {
			return `Duplicate label: ${label}. A configuration label identifies one reusable model + thinking combination; ` +
				"when multiple tasks select the same combination, split them into separate Agent calls without changing or suffixing the label";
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
	modelInfos: Record<string, ModelInfo>,
	respectInfo = true,
): { entry?: Omit<CatalogEntry, "info">; kind?: FailureKind; message?: string } {
	const resolved = respectInfo
		? resolveModel(ctx, model, thinking, modelInfos)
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
			"For new tasks, copy the selected configuration label exactly from the injected catalog. " +
			"The same combination label may be reused across calls, but tasks selecting the same combination must be split into separate Agent calls. " +
			"Use subagent_arr to create agents, or resume plus prompt to continue one completed agent. " +
			"No automatic model fallback, direct chat, steering, or JavaScript workflow orchestration.",
		promptSnippet: "Delegate isolated tasks with explicit agent and model configuration",
		parameters: AgentParams,
		executionMode: "parallel",

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = rawParams as AgentToolInput;
			if (process.env[SUBAGENT_ENV] === "1") {
				const hasResume = params.resume !== undefined;
				const tasks = params.subagent_arr ?? [
					{ agent_type: "unknown", prompt: params.prompt ?? "", model: "unknown", thinking: "off" as const },
				];
				const results = tasks.map((task, index) =>
					createFailureRun(
						hasResume
							? {
									kind: "resume",
									...(params.resume ? { agentId: params.resume } : {}),
									label: params.resume || "resume",
									agentType: "unknown",
									model: "unknown",
									thinking: "off",
									prompt: params.prompt ?? "",
							}
							: failureInput(task, index),
						"nested_delegation",
						"Subagents cannot delegate to other subagents; return the requested follow-up to the parent agent",
					),
				);
				return makeResult(hasResume ? "resume" : "create", results, true);
			}
			const hasCreate = params.subagent_arr !== undefined;
			const hasResume = params.resume !== undefined;
			const invalidMode = hasCreate === hasResume || (hasResume && !params.prompt?.trim());
			if (invalidMode) {
				const run = createFailureRun(
					{
						kind: hasResume ? "resume" : "create",
						label: params.resume || "invalid-request",
						agentType: "unknown",
						model: "unknown",
						thinking: "off",
						prompt: params.prompt ?? "",
					},
					"invalid_request",
					"Provide exactly one mode: subagent_arr, or resume plus a non-empty prompt",
				);
				return makeResult(hasResume ? "resume" : "create", [run], true);
			}

			const mode = hasResume ? "resume" : "create";
			const config = runtime.getConfig();
			const configError = runtime.getConfigError();
			if (!config || configError) {
				const tasks = params.subagent_arr ?? [
					{ agent_type: "unknown", prompt: params.prompt ?? "", model: "unknown", thinking: "off" as const },
				];
				const results = tasks.map((task, index) =>
					createFailureRun(
						mode === "resume"
							? {
									kind: "resume",
									...(params.resume ? { agentId: params.resume } : {}),
									label: params.resume || "resume",
									agentType: "unknown",
									model: "unknown",
									thinking: "off",
									prompt: params.prompt ?? "",
								}
							: failureInput(task, index),
						"configuration_error",
						configError ?? "Configuration is not initialized",
					),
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
			? tasks.map((task, index) => createFailureRun(failureInput(task, index), "invalid_request", shapeError))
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
	const candidates: Array<{ index: number; task: NewTaskInput; definition: AgentDefinition; entry: Omit<CatalogEntry, "info"> }> = [];
	for (const [index, task] of tasks.entries()) {
		const definition = registry.agents.get(task.agent_type);
		if (!definition) {
			results[index] = createFailureRun(
				failureInput(task, index),
				"unknown_agent",
				`Unknown agent_type: ${task.agent_type}. Available: ${[...registry.agents.keys()].join(", ") || "none"}`,
			);
			continue;
		}
		if (!isEnabled(config, task.agent_type)) {
			results[index] = createFailureRun(
				failureInput(task, index),
				"agent_disabled",
				`agent_type ${task.agent_type} is disabled. Use /scoped-agents and then /reload.`,
			);
			continue;
		}
		const resolved = resolveTaskModel(ctx, task.model, task.thinking, runtime.getModelInfos());
		if (!resolved.entry) {
			results[index] = createFailureRun(
				failureInput(task, index),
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
					failureInput(candidate.task, candidate.index),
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
				label: candidate.task.label?.trim() || `task-${candidate.index + 1}`,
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
					timeoutSec: config.execution.taskTimeoutSec,
					onUpdate: (updated) => {
						results[candidate.index] = updated;
						emitUpdate();
					},
				},
			});
		} catch (error) {
			results[candidate.index] = createFailureRun(
				failureInput(candidate.task, candidate.index),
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
	const existing = runtime.records.get(agentId);
	const baseInput = {
		kind: "resume" as const,
		agentId,
		runIndex: existing?.runCount ? existing.runCount + 1 : 0,
		label: existing?.label ?? agentId,
		agentType: existing?.agentType ?? "unknown",
		model: existing?.requestedModel ?? "unknown",
		thinking: existing?.requestedThinking ?? ("off" as const),
		prompt,
	};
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
		runtime.getModelInfos(),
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
	const run = createRun(record, "resume", prompt);
	const request: ExecutionRequest = {
		record,
		run,
		prompt,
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
