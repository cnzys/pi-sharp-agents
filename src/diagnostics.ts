import { Box, Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { buildModelCatalog, formatCatalogLine } from "./catalog.ts";
import type {
	AgentRecord,
	AgentRegistry,
	ConfigSnapshot,
	ModelEvaluation,
} from "./types.ts";

export const DIAGNOSTICS_ENTRY_TYPE = "sharp-agents/diagnostics";

export interface DiagnosticsState {
	config?: ConfigSnapshot;
	configError?: string;
	registry: AgentRegistry;
	evaluations: Record<string, ModelEvaluation>;
	records: AgentRecord[];
	recordDiagnostics: string[];
	activeCount: number;
	queuedCount: number;
}

function modelKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

export function formatAgentDiagnostics(ctx: ExtensionCommandContext, state: DiagnosticsState): string {
	const lines: string[] = ["# Sharp Agents diagnostics", ""];
	if (state.configError) lines.push(`Configuration error: ${state.configError}`, "");
	const config = state.config;
	if (config) {
		lines.push(
			"## Configuration",
			`user: ${config.paths.userConfig}`,
			`project: ${config.paths.projectConfig}${ctx.isProjectTrusted() ? " (trusted)" : " (not trusted)"}`,
			`evaluations: ${config.paths.userEvaluation}`,
			`project evaluations: ${config.paths.projectEvaluation}`,
			`storage: ${config.paths.storageRoot}`,
			`execution: maxTasks=${config.execution.maxTasksPerCall}, concurrency=${config.execution.maxConcurrency}, timeout=${config.execution.taskTimeoutSec}s, agentScope=${config.execution.agentScope}`,
			`scoped models: ${ctx.scopedModels.length === 0 ? "all available models" : ctx.scopedModels.map((entry) => modelKey(entry.model)).join(", ")}`,
			`running: ${state.activeCount}; queued: ${state.queuedCount}`,
			"",
		);
	}

	lines.push("## Agent types");
	for (const agent of [...state.registry.agents.values()].sort((a, b) => a.name.localeCompare(b.name))) {
		const enabled = !config || config.scopedAgents === undefined || config.scopedAgents.includes(agent.name);
		lines.push(
			`- ${agent.name} [${enabled ? "enabled" : "disabled"}; ${agent.source}] ${agent.description}`,
			`  tools: ${agent.tools?.join(", ") ?? "child defaults"}`,
			`  source: ${agent.filePath}`,
		);
		if (agent.ignoredDirectives.length > 0) {
			lines.push(`  ignored directives: ${agent.ignoredDirectives.join(", ")} (model/thinking come from the Agent call)`);
		}
	}
	for (const name of config?.scopedAgents ?? []) {
		if (!state.registry.agents.has(name)) lines.push(`- ${name} [enabled entry; currently undiscovered]`);
	}
	for (const diagnostic of state.registry.diagnostics) lines.push(`- diagnostic: ${diagnostic}`);

	const catalog = buildModelCatalog(ctx, state.evaluations);
	const candidateKeys = new Set(catalog.map((entry) => entry.key));
	lines.push("", "## Available models");
	if (catalog.length === 0) lines.push("- none");
	for (const entry of catalog) lines.push(`- ${formatCatalogLine(entry)}`);
	const knownModels = ctx.modelRegistry.getAll();
	const unavailable = knownModels
		.filter((model) => !candidateKeys.has(modelKey(model)))
		.map(modelKey)
		.sort();
	lines.push("", "## Unavailable or out-of-scope models");
	if (unavailable.length === 0) lines.push("- none");
	else for (const key of unavailable) lines.push(`- ${key}`);
	const orphanedEvaluations = Object.keys(state.evaluations)
		.filter((key) => !candidateKeys.has(key))
		.sort();
	lines.push("", "## Orphaned evaluation entries (not candidates)");
	if (orphanedEvaluations.length === 0) lines.push("- none");
	else for (const key of orphanedEvaluations) lines.push(`- ${key}`);

	lines.push("", "## Persistent agents");
	if (state.records.length === 0) lines.push("- none");
	for (const record of state.records.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
		const latest = record.runs.at(-1);
		lines.push(
			`- ${record.id} [${latest?.status ?? "no runs"}] ${record.agentType} · ${record.label} · runs=${record.runCount}`,
			`  model: ${record.requestedModel} · thinking: ${record.requestedThinking}`,
			`  session: ${record.sessionFile ?? "(not created)"}`,
			`  record: ${record.recordPath}`,
		);
	}
	for (const diagnostic of state.recordDiagnostics) lines.push(`- record diagnostic: ${diagnostic}`);
	return lines.join("\n");
}

export function registerDiagnosticsCommand(pi: ExtensionAPI, getState: () => DiagnosticsState): void {
	pi.registerEntryRenderer(DIAGNOSTICS_ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data as { text?: string } | undefined;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(theme.fg("customMessageText", data?.text ?? "No diagnostics"), 0, 0));
		return box;
	});
	pi.registerCommand("agents", {
		description: "Show Sharp Agents configuration, model scope and persistent-run diagnostics",
		handler: async (_args, ctx) => {
			const text = formatAgentDiagnostics(ctx, getState());
			pi.appendEntry(DIAGNOSTICS_ENTRY_TYPE, { text });
			ctx.ui.notify("Sharp Agents diagnostics added to the conversation. No runtime panel was opened.", "info");
		},
	});
}
