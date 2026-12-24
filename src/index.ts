import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "./agents.ts";
import { compareCodePoints } from "./catalog.ts";
import { getConfigPaths, loadConfiguration } from "./config.ts";
import {
	RUN_SERVICE_ENDPOINT_ENV,
	RUN_SERVICE_TOOL_NAME,
	RUN_SERVICE_TOKEN_ENV,
	SUBAGENT_ENV,
} from "./constants.ts";
import { registerDiagnosticsCommand, type DiagnosticsState } from "./diagnostics.ts";
import { ExecutionManager } from "./execution-manager.ts";
import { PiProcessExecutor } from "./process-executor.ts";
import { RecordStore } from "./record-store.ts";
import { RunServiceRuntime } from "./run-service-runtime.ts";
import {
	formatRunServiceResult,
	parseRunServiceArguments,
	RunServiceParams,
} from "./run-service-tool.ts";
import {
	buildAgentDirectorySection,
	buildModelDirectorySection,
	buildRuntimeModelDirectorySection,
	buildStaticRoutingSection,
} from "./routing-context.ts";
import { runScopedAgentsCommand } from "./scoped-agents.ts";
import { SessionStore } from "./session-store.ts";
import { createAgentTool } from "./tool.ts";
import type { AgentRegistry, ConfigSnapshot, ModelPoolEntry } from "./types.ts";

const EMPTY_REGISTRY: AgentRegistry = { agents: new Map(), diagnostics: [] };
const SESSION_SHUTDOWN_BUDGET_MS = 4000;

function clearRunServiceEnvironment(): void {
	delete process.env[RUN_SERVICE_ENDPOINT_ENV];
	delete process.env[RUN_SERVICE_TOKEN_ENV];
}

function captureShutdownOperation(operation: (() => Promise<void>) | undefined): Promise<void> {
	if (!operation) return Promise.resolve();
	try {
		return operation();
	} catch (error) {
		return Promise.reject(error);
	}
}

async function settleShutdownOperations(operations: Promise<void>[]): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.allSettled(operations),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, SESSION_SHUTDOWN_BUDGET_MS);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export default function sharpAgents(pi: ExtensionAPI): void {
	// The child extension set is controlled by the user-level subagent whitelist.
	// This extension never registers itself or discovered project extensions there.
	if (process.env[SUBAGENT_ENV] === "1") return;

	let config: ConfigSnapshot | undefined;
	let configError: string | undefined;
	let modelPoolEntries: Record<string, ModelPoolEntry> = {};
	let registry: AgentRegistry = EMPTY_REGISTRY;
	let records: RecordStore | undefined;
	let manager: ExecutionManager | undefined;
	let runServiceRuntime: RunServiceRuntime | undefined;
	let toolRegistered = false;

	const initialize = (ctx: ExtensionContext) => {
		const loaded = loadConfiguration(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
		configError = loaded.error;
		if (loaded.snapshot) {
			config = loaded.snapshot;
			modelPoolEntries = loaded.modelPoolEntries;
			registry = discoverAgents(config, { projectTrusted: ctx.isProjectTrusted() });
		} else {
			modelPoolEntries = {};
			registry = EMPTY_REGISTRY;
		}

		// A valid storage path is independent of TOML execution settings. Use the
		// conventional location for read-only diagnostics after a config failure.
		const storageRoot = config?.paths.storageRoot ?? getConfigPaths(ctx.cwd).storageRoot;
		records = new RecordStore(new SessionStore(storageRoot));
		records.rebuild(ctx);
		manager = new ExecutionManager(
			new PiProcessExecutor(),
			records,
			config?.execution.maxConcurrency ?? 1,
		);

		if (!toolRegistered && records && manager) {
			const activeRecords = records;
			const activeManager = manager;
			pi.registerTool(
				createAgentTool({
					pi,
					records: activeRecords,
					manager: activeManager,
					getConfig: () => config,
					getConfigError: () => configError,
					getRegistry: () => registry,
					getModelPoolEntries: () => modelPoolEntries,
				}),
			);
			toolRegistered = true;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		initialize(ctx);

		const previousRuntime = runServiceRuntime;
		runServiceRuntime = undefined;
		if (previousRuntime) {
			try {
				await previousRuntime.shutdown();
			} catch {
				// A failed previous runtime must not prevent the replacement session from starting.
			}
		}

		const sessionId = ctx.sessionManager.getSessionId?.();
		// A runtime cannot isolate service state without a stable session identity.
		if (sessionId === undefined) {
			clearRunServiceEnvironment();
			return;
		}

		const runtime = new RunServiceRuntime({
			projectRoot: ctx.cwd,
			trustedProject: ctx.isProjectTrusted(),
			sessionId,
		});
		runServiceRuntime = runtime;
		try {
			const info = await runtime.start();
			process.env[RUN_SERVICE_ENDPOINT_ENV] = info.endpoint;
			process.env[RUN_SERVICE_TOKEN_ENV] = info.token;
		} catch (error) {
			runServiceRuntime = undefined;
			clearRunServiceEnvironment();
			if (ctx.hasUI) {
				ctx.ui.notify(`Failed to start run_service: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		}
	});

	pi.on("session_tree", async (_event, ctx) => {
		records?.rebuild(ctx);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const { sections, skills } = event.systemPromptOptions;
		sections.sharp_agents = buildStaticRoutingSection();
		sections.sharp_agents_agents = buildAgentDirectorySection(config, registry);
		sections.sharp_agents_models = buildModelDirectorySection(config, ctx, modelPoolEntries, configError);
		sections.sharp_agents_runtime_models = buildRuntimeModelDirectorySection(ctx);
		if (Array.isArray(skills)) {
			event.systemPromptOptions.skills = [...skills].sort((a, b) =>
				compareCodePoints(a.name, b.name) || compareCodePoints(a.filePath, b.filePath),
			);
		}
	});

	pi.on("session_shutdown", async () => {
		const runtime = runServiceRuntime;
		const activeManager = manager;
		const operations = [
			captureShutdownOperation(runtime ? () => runtime.shutdown() : undefined),
			captureShutdownOperation(activeManager ? () => activeManager.cancelAll() : undefined),
		];
		runServiceRuntime = undefined;
		clearRunServiceEnvironment();
		await settleShutdownOperations(operations);
	});

	pi.registerCommand("scoped-agents", {
		description: "Edit the global agent_type enable list; run /reload afterwards to apply it",
		handler: async (_args, ctx) => {
			if (!config) {
				ctx.ui.notify(`Sharp Agents is not configured: ${configError ?? "not initialized"}`, "error");
				return;
			}
			await runScopedAgentsCommand(ctx, config, registry);
		},
	});

	registerDiagnosticsCommand(pi, (): DiagnosticsState => ({
		...(config ? { config } : {}),
		...(configError ? { configError } : {}),
		registry,
		modelPoolEntries,
		records: records?.all() ?? [],
		recordDiagnostics: records?.diagnostics ?? [],
		activeCount: manager?.activeCount() ?? 0,
		queuedCount: manager?.queuedCount() ?? 0,
	}));

	pi.registerTool(defineTool({
		name: RUN_SERVICE_TOOL_NAME,
		label: "Run Service",
		description: "Run and inspect long-running services while developing and testing software in the current project. Start a service with an explicit command and a cwd within the project root, then use status, logs, stop, or list to manage it. Starting services requires a trusted project.",
		promptSnippet: "Run, inspect, and stop project development services",
		promptGuidelines: [
			"Use run_service for long-running development or test services that must stay alive across tool calls; use bash for short-lived commands.",
		],
		parameters: RunServiceParams,
		async execute(_toolCallId, params) {
			const input = parseRunServiceArguments(params);
			if (!runServiceRuntime) throw new Error("run_service is unavailable because its session runtime is not initialized");
			const result = await runServiceRuntime.execute(input);
			return {
				content: [{ type: "text", text: formatRunServiceResult(result) }],
				details: result,
			};
		},
	}));
}
