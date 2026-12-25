export const EXTENSION_NAME = "pi-sharp-agents";
export const SUBAGENT_ENV = "PI_SHARP_AGENTS_SUBAGENT";
export const RUN_SERVICE_TOOL_NAME = "run_service";
export const RUN_SERVICE_STATUS_KEY = "run-services";
export const RUN_SERVICE_ENDPOINT_ENV = "PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT";
export const RUN_SERVICE_TOKEN_ENV = "PI_SHARP_AGENTS_RUN_SERVICE_TOKEN";
export const REWIND_DISABLED_ENV = "PI_REWIND_DISABLED";
export const AGENT_ENTRY_TYPE = "sharp-agents/agent";
export const CONFIG_VERSION = 1;
export const RECORD_VERSION = 1;
export const MAX_TASKS_PER_CALL = 8;
export const MAX_CONCURRENCY = 8;
export const DEFAULT_MAX_TASKS_PER_CALL = 8;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_TASK_TIMEOUT_SEC = 900;
export const OUTPUT_MAX_BYTES = 50 * 1024;
export const OUTPUT_MAX_LINES = 2000;
export const STREAM_UPDATE_INTERVAL_MS = 80;
export const PROCESS_KILL_GRACE_MS = 5000;

/** Pi 1.10.0 built-ins that remain available to every subagent. */
export const BUILTIN_SUBAGENT_EXTENSIONS = [
	"builtin:llama.cpp",
	"builtin:codemode",
	"builtin:tool-search",
	"builtin:mcp",
] as const;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const MODEL_LEVELS = ["M0", "M1", "M2", "M3"] as const;
export const TASK_LEVELS = ["T0", "T1", "T2", "T3"] as const;

export const NESTED_DELEGATION_TOOLS = [
	"Agent",
	"subagent",
	"SubagentWorkflow",
	"steer_subagent",
	"send_subagent_message",
] as const;

export const SUBAGENT_DELEGATION_NOTICE = `# 重要限制：禁止继续委派

你是 subagent。禁止继续委派 subagent，也不得调用 Agent、subagent、SubagentWorkflow、steer_subagent、send_subagent_message，或通过 MCP、其他扩展、shell 启动新的 Pi 会话等方式变相委派。需要进一步拆分任务时，把具体建议和所需上下文返回给父 Agent，由父 Agent 决定是否重新委派。`;

/** Subagent processes exclude only nested delegation tools; MCP tools follow Pi tool exposure and agent tools allowlists. */
export const CHILD_EXCLUDED_TOOLS = [...NESTED_DELEGATION_TOOLS];
