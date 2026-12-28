import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "./agents.ts";
import { compareCodePoints } from "./catalog.ts";
import { getConfigPaths, loadConfiguration } from "./config.ts";
import {
	RUN_SERVICE_ENDPOINT_ENV,
	RUN_SERVICE_STATUS_KEY,
	RUN_SERVICE_TOOL_NAME,
	RUN_SERVICE_TOKEN_ENV,
	SUBAGENT_ENV,
} from "./constants.ts";
import { registerDiagnosticsCommand, type DiagnosticsState } from "./diagnostics.ts";
import { ExecutionManager } from "./execution-manager.ts";
import { PiProcessExecutor } from "./process-executor.ts";
import { RecordStore } from "./record-store.ts";
import { RunServiceRuntime } from "./run-service-runtime.ts";
import { ServicesOverlayComponent, RUN_SERVICE_UI_REFRESH_MS } from "./run-service-ui.ts";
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
import { AgentToolGuard } from "./tool-guard.ts";
import { createAgentTool, type AgentToolRuntime } from "./tool.ts";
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
	let runServicePollTimer: ReturnType<typeof setInterval> | undefined;
	let publishedRunServiceStatus: string | undefined;
	let toolGuard: AgentToolGuard | undefined;
	const activeServiceOverlays = new Set<ServicesOverlayComponent>();

	const publishRunServiceStatus = (ctx: ExtensionContext, text: string): void => {
		if (publishedRunServiceStatus === text) return;
		ctx.ui?.setStatus?.(RUN_SERVICE_STATUS_KEY, text);
		publishedRunServiceStatus = text;
	};

	const refreshRunServiceStatus = async (ctx: ExtensionContext): Promise<void> => {
		const runtime = runServiceRuntime;
		let running = 0;
		if (runtime) {
			try {
				const result = await runtime.execute({ action: "list" });
				if (result.action === "list" && "services" in result) {
					running = result.services.filter((service) => service.status === "running").length;
				}
			} catch {
				// A transient runtime failure must not break tool execution or session startup.
			}
		}
		if (runtime !== runServiceRuntime) return;
		publishRunServiceStatus(ctx, `${running} serv`);
	};

	const stopRunServiceUi = (ctx: ExtensionContext): void => {
		if (runServicePollTimer) {
			clearInterval(runServicePollTimer);
			runServicePollTimer = undefined;
		}
		for (const overlay of activeServiceOverlays) overlay.close();
		activeServiceOverlays.clear();
		if (publishedRunServiceStatus !== undefined) {
			ctx.ui?.setStatus?.(RUN_SERVICE_STATUS_KEY, undefined);
			publishedRunServiceStatus = undefined;
		}
	};

	const startRunServicePolling = (ctx: ExtensionContext, runtime: RunServiceRuntime): void => {
		if (ctx.mode !== "tui" || runServicePollTimer) return;
		runServicePollTimer = setInterval(() => {
			if (runServiceRuntime === runtime) void refreshRunServiceStatus(ctx);
		}, RUN_SERVICE_UI_REFRESH_MS);
		runServicePollTimer.unref?.();
	};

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
	};

	pi.on("session_start", async (_event, ctx) => {
		stopRunServiceUi(ctx);
		toolGuard?.dispose();
		toolGuard = new AgentToolGuard();
		let initializeFailed = false;
		try {
			initialize(ctx);
		} catch (error) {
			initializeFailed = true;
			const message = error instanceof Error ? error.message : String(error);
			config = undefined;
			configError = `Sharp Agents initialization failed: ${message}`;
			modelPoolEntries = {};
			registry = EMPTY_REGISTRY;
			records = undefined;
			manager = undefined;
			if (ctx.hasUI) ctx.ui.notify(`Sharp Agents failed to initialize: ${message}`, "error");
		}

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
		let started = false;
		// A runtime cannot isolate service state without a stable session identity.
		if (sessionId === undefined) {
			clearRunServiceEnvironment();
		} else {
			const runtime = new RunServiceRuntime({
				projectRoot: ctx.cwd,
				// initialize() may have thrown from the trust check itself; never re-throw here.
				trustedProject: initializeFailed ? false : ctx.isProjectTrusted(),
				sessionId,
			});
			runServiceRuntime = runtime;
			try {
				const info = await runtime.start();
				process.env[RUN_SERVICE_ENDPOINT_ENV] = info.endpoint;
				process.env[RUN_SERVICE_TOKEN_ENV] = info.token;
				started = true;
			} catch (error) {
				runServiceRuntime = undefined;
				clearRunServiceEnvironment();
				if (ctx.hasUI) {
					ctx.ui.notify(`Failed to start run_service: ${error instanceof Error ? error.message : String(error)}`, "error");
				}
			}
		}
		await refreshRunServiceStatus(ctx);
		if (started && runServiceRuntime) startRunServicePolling(ctx, runServiceRuntime);
	});

	pi.on("session_tree", async (_event, ctx) => {
		records?.rebuild(ctx);
	});

	pi.on("tool_execution_start", (event) => {
		toolGuard?.handleToolExecutionStart(event);
	});

	pi.on("tool_execution_end", (event) => {
		toolGuard?.handleToolExecutionEnd(event);
	});

	pi.on("context", (event) => toolGuard?.handleContext(event));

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

	pi.on("session_shutdown", async (_event, ctx) => {
		stopRunServiceUi(ctx);
		toolGuard?.dispose();
		toolGuard = undefined;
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

	pi.registerCommand("serv", {
		description: "Inspect and manage run services in an interactive overlay",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function") {
				ctx.ui.notify("Run service browser requires the interactive TUI.", "warning");
				return;
			}
			const runtime = runServiceRuntime;
			if (!runtime) {
				ctx.ui.notify("Run service runtime is not initialized.", "warning");
				return;
			}
			let component: ServicesOverlayComponent | undefined;
			try {
				await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
					component = new ServicesOverlayComponent({
						tui,
						theme,
						keybindings,
						runtime,
						onClose: () => done(),
					});
					activeServiceOverlays.add(component);
					return component;
				}, {
					overlay: true,
					overlayOptions: { anchor: "center", width: "90%", minWidth: 36, maxHeight: 26, margin: 2 },
					blocked: { kind: "question", message: "Run services" },
				});
			} finally {
				if (component) {
					activeServiceOverlays.delete(component);
					component.dispose();
				}
			}
		},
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
		...(toolGuard ? { agentSchemaGuard: toolGuard.diagnostics() } : {}),
	}));

	const agentToolRuntime: AgentToolRuntime = {
		pi,
		// The tool is registered at load time, but session-scoped state is created later by
		// initialize() on session_start: getters make every access read the current session's instances.
		get records() { return records; },
		get manager() { return manager; },
		getConfig: () => config,
		getConfigError: () => configError,
		getRegistry: () => registry,
		getModelPoolEntries: () => modelPoolEntries,
	};
	pi.registerTool(createAgentTool(agentToolRuntime));

	pi.registerTool(defineTool({
		name: RUN_SERVICE_TOOL_NAME,
		label: "Run Service",
		description: "Run and inspect long-running services while developing and testing software in the current project. Start a service with an explicit command and a cwd within the project root, then use status, logs, stop, or list to manage it. Starting services requires a trusted project.",
		promptSnippet: "Run, inspect, and stop project development services",
		promptGuidelines: [
			"Use run_service for long-running development or test services that must stay alive across tool calls; use bash for short-lived commands.",
		],
		parameters: RunServiceParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const input = parseRunServiceArguments(params);
			const runtime = runServiceRuntime;
			if (!runtime) throw new Error("run_service is unavailable because its session runtime is not initialized");
			try {
				const result = await runtime.execute(input, { signal });
				const aborted = "code" in result && result.code === "aborted";
				return {
					content: [{ type: "text" as const, text: formatRunServiceResult(result) }],
					details: result,
					...(aborted ? { isError: true } : {}),
				};
			} finally {
				if (ctx) await refreshRunServiceStatus(ctx);
			}
		},
	}));
}
