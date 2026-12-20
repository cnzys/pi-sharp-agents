import type { Usage } from "@earendil-works/pi-ai";
import type { THINKING_LEVELS } from "./constants.ts";

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type AgentSource = "built-in" | "user" | "project";
export type AgentScope = "user" | "project" | "both";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "aborted";
export type FailureKind =
	| "invalid_request"
	| "configuration_error"
	| "unknown_agent"
	| "agent_disabled"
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
	userEvaluation: string;
	projectEvaluation: string;
	userAgentsDir: string;
	projectAgentsDir: string;
	storageRoot: string;
}

export interface ConfigSnapshot {
	version: number;
	execution: ExecutionConfig;
	/** Undefined means every discovered agent is enabled. An empty array disables all. */
	scopedAgents?: string[];
	paths: ConfigPaths;
}

export interface ModelEvaluation {
	billingType: "local" | "plan" | "api";
	size: "small" | "medium" | "large";
	modalities: string[];
	difficulties: Array<"L1" | "L2" | "L3">;
	strengths: string[];
	excludedTasks: string[];
	thinkingLevels: ThinkingLevel[];
	notes: string;
}

export interface LoadedConfiguration {
	snapshot?: ConfigSnapshot;
	evaluations: Record<string, ModelEvaluation>;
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
	startedAt?: string;
	finishedAt?: string;
}

export interface AgentToolDetails {
	mode: "create" | "resume";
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

export interface CatalogEntry extends ModelRuntimeInfo {
	key: string;
	evaluation?: ModelEvaluation;
}

export interface NewTaskInput {
	label?: string;
	agent_type: string;
	prompt: string;
	model: string;
	thinking: ThinkingLevel;
}

export interface AgentToolInput {
	subagent_arr?: NewTaskInput[];
	resume?: string;
	prompt?: string;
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
