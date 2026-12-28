import { Box, Text } from "@earendil-works/pi-tui";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  buildModelCatalog,
  formatCatalogLine,
  getSupportedThinkingLevels,
} from "./catalog.ts";
import type { AgentSchemaGuardDiagnostics } from "./tool-guard.ts";
import type {
  AgentRecord,
  AgentRegistry,
  ConfigSnapshot,
  ModelPoolEntry,
} from "./types.ts";

export const DIAGNOSTICS_ENTRY_TYPE = "sharp-agents/diagnostics";

export interface DiagnosticsState {
  config?: ConfigSnapshot;
  configError?: string;
  registry: AgentRegistry;
  modelPoolEntries: Record<string, ModelPoolEntry>;
  records: AgentRecord[];
  recordDiagnostics: string[];
  activeCount: number;
  queuedCount: number;
  agentSchemaGuard?: AgentSchemaGuardDiagnostics;
}

function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

export function formatAgentDiagnostics(
  ctx: ExtensionCommandContext,
  state: DiagnosticsState,
): string {
  const lines: string[] = ["# Sharp Agents diagnostics", ""];
  if (state.configError)
    lines.push(`Configuration error: ${state.configError}`, "");
  const config = state.config;
  if (config) {
    lines.push(
      "## Configuration",
      `user: ${config.paths.userConfig}`,
      `project: ${config.paths.projectConfig}${ctx.isProjectTrusted() ? " (trusted)" : " (not trusted)"}`,
      `model pool: ${config.paths.userModelPool}`,
      `project model pool: ${config.paths.projectModelPool}`,
      `storage: ${config.paths.storageRoot}`,
      `execution: maxTasks=${config.execution.maxTasksPerCall}, concurrency=${config.execution.maxConcurrency}, timeout=${config.execution.taskTimeoutSec}s, agentScope=${config.execution.agentScope}`,
      `scoped models: ${ctx.scopedModels.length === 0 ? "all available models" : ctx.scopedModels.map((entry) => modelKey(entry.model)).join(", ")}`,
      `subagent extensions: ${config.subagentExtensions.length > 0 ? config.subagentExtensions.join(", ") : "(none; Pi built-ins are always loaded)"}`,
      `running: ${state.activeCount}; queued: ${state.queuedCount}`,
      "",
    );
  }
  if (state.agentSchemaGuard) {
    const guard = state.agentSchemaGuard;
    lines.push(
      "## Agent schema guard",
      `schemaRejected: ${guard.schemaRejected}; identicalResend: ${guard.identicalResend}; correctionsInjected: ${guard.correctionsInjected}`,
    );
    if (guard.lastFailure) {
      const failure = guard.lastFailure;
      lines.push(
        `last failure: signature=${failure.signature} mode=${failure.mode} missing=${failure.missingFields.length > 0 ? failure.missingFields.join(",") : "none"} repeats=${failure.repeats}`,
      );
    } else {
      lines.push("last failure: none");
    }
    lines.push("");
  }

  lines.push("## Agent types");
  for (const agent of [...state.registry.agents.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const enabled =
      !config ||
      config.scopedAgents === undefined ||
      config.scopedAgents.includes(agent.name);
    lines.push(
      `- ${agent.name} [${enabled ? "enabled" : "disabled"}; ${agent.source}] ${agent.description}`,
      `  tools: ${agent.tools?.join(", ") ?? "child defaults"}`,
      `  source: ${agent.filePath}`,
    );
    if (agent.ignoredDirectives.length > 0) {
      lines.push(
        `  ignored directives: ${agent.ignoredDirectives.join(", ")} (model/thinking come from the Agent call)`,
      );
    }
  }
  for (const name of config?.scopedAgents ?? []) {
    if (!state.registry.agents.has(name))
      lines.push(`- ${name} [enabled entry; currently undiscovered]`);
  }
  for (const diagnostic of state.registry.diagnostics)
    lines.push(`- diagnostic: ${diagnostic}`);

  const catalog =
    config && !state.configError
      ? buildModelCatalog(ctx, state.modelPoolEntries)
      : [];
  const candidateLabels = new Set(catalog.map((entry) => entry.info.label));
  const fallbackModels = new Set(
    catalog
      .filter((entry) => entry.source === "main-agent-fallback")
      .map((entry) => entry.key),
  );
  lines.push("", "## Available model + thinking combinations");
  if (catalog.length === 0) {
    if (state.configError)
      lines.push(
        "- none (configuration error; no executable delegation candidates)",
      );
    else if (!config)
      lines.push(
        "- none (configuration is not initialized; no executable delegation candidates)",
      );
    else lines.push("- none");
  }
  for (const entry of catalog) lines.push(`- ${formatCatalogLine(entry)}`);
  const scopedRuntime = ctx.modelRegistry
    .getAvailable()
    .filter(
      (model) =>
        ctx.scopedModels.length === 0 ||
        ctx.scopedModels.some(
          (scoped) => modelKey(scoped.model) === modelKey(model),
        ),
    );
  const missing = scopedRuntime.filter(
    (model) =>
      !fallbackModels.has(modelKey(model)) &&
      !Object.values(state.modelPoolEntries).some(
        (info) => info.model === modelKey(model),
      ),
  );
  lines.push(
    "",
    "## Available models missing model pool configuration (new delegation blocked)",
  );
  if (missing.length === 0) lines.push("- none");
  else for (const model of missing) lines.push(`- ${modelKey(model)}`);
  const unavailable = ctx.modelRegistry
    .getAll()
    .filter(
      (model) =>
        !scopedRuntime.some(
          (available) => modelKey(available) === modelKey(model),
        ),
    )
    .map(modelKey)
    .sort();
  lines.push("", "## Unavailable or out-of-scope models");
  if (unavailable.length === 0) lines.push("- none");
  else for (const key of unavailable) lines.push(`- ${key}`);
  const orphanedModelPoolEntries = Object.values(state.modelPoolEntries)
    .filter((info) => !candidateLabels.has(info.label))
    .sort((a, b) => a.label.localeCompare(b.label));
  lines.push("", "## Orphaned model + thinking entries (not candidates)");
  if (orphanedModelPoolEntries.length === 0) lines.push("- none");
  else
    for (const info of orphanedModelPoolEntries) {
      const registered = ctx.modelRegistry
        .getAll()
        .find((candidate) => modelKey(candidate) === info.model);
      let reason: string;
      if (!registered) reason = "model unregistered";
      else if (
        !ctx.modelRegistry
          .getAvailable()
          .some((candidate) => modelKey(candidate) === info.model)
      )
        reason = "model unavailable";
      else if (
        ctx.scopedModels.length > 0 &&
        !ctx.scopedModels.some(
          (scoped) => modelKey(scoped.model) === info.model,
        )
      )
        reason = "out of scope";
      else if (!getSupportedThinkingLevels(registered).includes(info.thinking))
        reason = "thinking unsupported";
      else reason = "not a candidate";
      lines.push(
        `- ${info.label} | model=${info.model} | thinking=${info.thinking} | reason=${reason}`,
      );
    }

  lines.push("", "## Persistent agents");
  if (state.records.length === 0) lines.push("- none");
  for (const record of state.records.sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    const latest = record.runs.at(-1);
    lines.push(
      `- ${record.id} [${latest?.status ?? "no runs"}] ${record.agentType} · ${record.label} · runs=${record.runCount}`,
      `  model: ${record.requestedModel} · thinking: ${record.requestedThinking}`,
      `  session: ${record.sessionFile ?? "(not created)"}`,
      `  record: ${record.recordPath}`,
    );
  }
  for (const diagnostic of state.recordDiagnostics)
    lines.push(`- record diagnostic: ${diagnostic}`);
  return lines.join("\n");
}

export function registerDiagnosticsCommand(
  pi: ExtensionAPI,
  getState: () => DiagnosticsState,
): void {
  pi.registerEntryRenderer(DIAGNOSTICS_ENTRY_TYPE, (entry, _options, theme) => {
    const data = entry.data as { text?: string } | undefined;
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(
      new Text(
        theme.fg("customMessageText", data?.text ?? "No diagnostics"),
        0,
        0,
      ),
    );
    return box;
  });
  pi.registerCommand("agents", {
    description:
      "Show Sharp Agents configuration, model scope and persistent-run diagnostics",
    handler: async (_args, ctx) => {
      const text = formatAgentDiagnostics(ctx, getState());
      pi.appendEntry(DIAGNOSTICS_ENTRY_TYPE, { text });
      ctx.ui.notify(
        "Sharp Agents diagnostics added to the conversation. No runtime panel was opened.",
        "info",
      );
    },
  });
}
