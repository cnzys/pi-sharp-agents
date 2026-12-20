export const EXTENSION_NAME = "pi-sharp-agents";
export const SUBAGENT_ENV = "PI_SHARP_AGENTS_SUBAGENT";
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

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const NESTED_DELEGATION_TOOLS = [
	"Agent",
	"subagent",
	"SubagentWorkflow",
	"steer_subagent",
	"send_subagent_message",
] as const;

/** Plain --tools allowlists retain MCP tools unless they are excluded explicitly. */
export const CHILD_EXCLUDED_TOOLS = [...NESTED_DELEGATION_TOOLS, "mcp__*"] as const;
