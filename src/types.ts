import type { Usage } from "@earendil-works/pi-ai";
import type { MODEL_LEVELS, TASK_LEVELS, THINKING_LEVELS } from "./constants.ts";

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type AgentSource = "built-in" | "user" | "project";
export type AgentScope = "user" | "project" | "both";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "aborted";
export type FailureKind =
	| "invalid_request"
	| "configuration_error"
	| "unknown_agent"
	| "agent_disabled"
	| "nested_delegation"
	| "project_agent_denied"
	| "unknown_resume"
	| "resume_busy"
	| "resume_unavailable"
	| "model_unavailable"
	| "unsupported_thinking"
	| "spawn_failed"
	| "provider_error"
	| "model_mismatch"
	| "timeout"
	| "output_limit"
	| "aborted"
	| "unknown_failure";

export interface ExecutionConfig {
	maxTasksPerCall: number;
	maxConcurrency: number;
	taskTimeoutSec: number;
	agentScope: AgentScope;
	confirmProjectAgents: boolean;
}

export interface ConfigPaths {
	userConfig: string;
	projectConfig: string;
	userModelPool: string;
	/** User-level runtime source for all entries' tags. */
	userModelTags: string;
	projectModelPool: string;
	userAgentsDir: string;
	projectAgentsDir: string;
	storageRoot: string;
}

export interface ModelPoolExclusions {
	excludedModels: string[];
	excludedPrefixes: string[];
}

export interface ConfigSnapshot {
	version: number;
	execution: ExecutionConfig;
	modelPoolExclusions: ModelPoolExclusions;
	/** Undefined means every discovered agent is enabled. An empty array disables all. */
	scopedAgents?: string[];
	/** User-approved extension sources for subagent processes; built-ins are added by the executor. */
	subagentExtensions: string[];
	paths: ConfigPaths;
}

export type ModelLevel = (typeof MODEL_LEVELS)[number];
export type TaskLevel = (typeof TASK_LEVELS)[number];

/** One exact, routable model + thinking combination. The map key equals label. */
export interface ModelPoolEntry {
	model: string;
	thinking: ThinkingLevel;
	/** Fixed model-level grade of this model + thinking combination, not a task difficulty cap. */
	level: ModelLevel;
	label: string;
	/** Derived internally from model-tag.toml, never model_pool.toml. */
	tags: string[];
	modalities: string[];
}

export interface LoadedConfiguration {
	snapshot?: ConfigSnapshot;
	modelPoolEntries: Record<string, ModelPoolEntry>;
	error?: string;
}

export interface AgentDefinition {
	name: string;
	description: string;
	tools?: string[];
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
	ignoredDirectives: string[];
}

export interface AgentRegistry {
	agents: Map<string, AgentDefinition>;
	diagnostics: string[];
}

export interface AgentSnapshot {
	name: string;
	description: string;
	tools?: string[];
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
}

export interface AgentRecord {
	version: number;
	id: string;
	ownerParentSessionId: string;
	ownerParentSessionFile?: string;
	label: string;
	agentType: string;
	requestedModel: string;
	requestedThinking: ThinkingLevel;
	contextWindow?: number;
	cwd: string;
	snapshotPath: string;
	recordPath: string;
	sessionDir: string;
	sessionFile?: string;
	runCount: number;
	createdAt: string;
	agentSnapshot: AgentSnapshot;
	runs: AgentRun[];
	sourceAgentId?: string;
	/** Whether the creating parent had an active trusted-project context. */
	projectTrusted?: boolean;
}

export interface RunError {
	kind: FailureKind;
	message: string;
	stderr?: string;
	stopReason?: string;
	signal?: string;
	diagnosticPath?: string;
}

export interface RunMetrics {
	executionMs: number;
	generationMs: number;
	outputTokens: number;
	tokensPerSecond?: number;
	cachePercent?: number;
	cacheRead?: number;
	promptTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	contextPercent?: number;
}

export interface ToolActivity {
	toolCallId: string;
	toolName: string;
	args: unknown;
	status: "running" | "completed" | "failed";
	output?: string;
}

export interface AgentRun {
	agentId: string;
	runIndex: number;
	kind: "create" | "resume";
	label: string;
	agentType: string;
	requestedModel: string;
	requestedThinking: ThinkingLevel;
	prompt: string;
	status: RunStatus;
	effectiveModel?: string;
	effectiveThinking?: string;
	output: string;
	error?: RunError;
	usage?: Usage;
	turns: number;
	metrics: RunMetrics;
	activities: ToolActivity[];
	diagnosticPath?: string;
	sessionFile?: string;
	/** 完整纯文本输出的持久化文件绝对路径 */
	outputPath?: string;
	startedAt?: string;
	finishedAt?: string;
}

export type AgentToolMode = "create" | "resume" | "mixed";

export interface AgentToolDetails {
	mode: AgentToolMode;
	results: AgentRun[];
	isError: boolean;
}

export interface ModelRuntimeInfo {
	provider: string;
	id: string;
	contextWindow: number;
	input: string[];
	reasoning: boolean;
	thinkingLevels: ThinkingLevel[];
}

export interface ModelRuntimeEntry extends ModelRuntimeInfo {
	/** Exact base provider/modelId, shared by entries for different thinking levels. */
	key: string;
}

export interface ConfiguredCatalogEntry extends ModelRuntimeEntry {
	source: "configured";
	info: ModelPoolEntry;
}

export interface MainAgentFallbackInfo {
	model: string;
	thinking: ThinkingLevel;
	label: string;
	modalities: string[];
}

export interface MainAgentFallbackCatalogEntry extends ModelRuntimeEntry {
	source: "main-agent-fallback";
	info: MainAgentFallbackInfo;
}

export type CatalogEntry = ConfiguredCatalogEntry | MainAgentFallbackCatalogEntry;

export interface NewTaskInput {
	mode: "create";
	label: string;
	agent_type: string;
	prompt: string;
	model: string;
	thinking: ThinkingLevel;
}

export interface ResumeTaskInput {
	mode: "resume";
	label: string;
	resume: string;
	prompt: string;
}

export type TaskInput = NewTaskInput | ResumeTaskInput;

export interface AgentToolInput {
	subagent_arr: TaskInput[];
}

export interface ParentEntryData {
	recordPath: string;
	agentId: string;
	ownerParentSessionId: string;
}

export interface ExecutionRequest {
	record: AgentRecord;
	run: AgentRun;
	prompt: string;
	/** Current ConfigSnapshot whitelist, never persisted on the agent record. */
	extensions: string[];
	forkFromSessionFile?: string;
	timeoutSec: number;
	onUpdate?: (run: AgentRun) => void;
}

export interface ProcessExecutor {
	execute(request: ExecutionRequest, signal: AbortSignal | undefined): Promise<AgentRun>;
	cancel(agentId: string): Promise<void>;
	cancelAll(): Promise<void>;
	activeCount(): number;
}
