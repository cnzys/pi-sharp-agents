import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildModelCatalog, formatCatalogLine, type ModelCatalogContext } from "./catalog.ts";
import type { AgentRegistry, CatalogEntry, ConfigSnapshot, ModelEvaluation } from "./types.ts";

const ROUTING_RESOURCE = fileURLToPath(new URL("../resources/routing.md", import.meta.url));

function inline(value: string): string {
	return value.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|").trim();
}

function formatAgentTools(tools: string[] | undefined): string {
	if (tools === undefined) return "default";
	if (tools.length === 0) return "none";
	return tools.map(inline).join(",");
}

export function buildRoutingSection(
	config: ConfigSnapshot,
	registry: AgentRegistry,
	catalog: CatalogEntry[],
): string;
export function buildRoutingSection(
	config: ConfigSnapshot,
	registry: AgentRegistry,
	ctx: ModelCatalogContext,
	evaluations: Record<string, ModelEvaluation>,
): string;
export function buildRoutingSection(
	config: ConfigSnapshot,
	registry: AgentRegistry,
	catalogOrContext: CatalogEntry[] | ModelCatalogContext,
	evaluations: Record<string, ModelEvaluation> = {},
): string {
	const catalog = Array.isArray(catalogOrContext)
		? catalogOrContext
		: buildModelCatalog(catalogOrContext, evaluations);
	const routing = fs.readFileSync(ROUTING_RESOURCE, "utf8").trimEnd();
	const enabledNames = config.scopedAgents === undefined ? undefined : new Set(config.scopedAgents);
	const agents = [...registry.agents.values()]
		.filter((agent) => enabledNames === undefined || enabledNames.has(agent.name))
		.sort((a, b) => a.name.localeCompare(b.name));
	const agentLines = agents.length > 0
		? agents.map((agent) =>
			`- ${inline(agent.name)} (${agent.source}) | tools=${formatAgentTools(agent.tools)} | ${inline(agent.description)}`,
		)
		: ["- (none; no agent_type is currently enabled)"];
	const modelLines = catalog.length > 0
		? catalog.map((entry) => `- ${formatCatalogLine(entry)}`)
		: ["- (none; no model is currently available in the Pi registry and scoped models)"];

	return `${routing}\n\n## 当前启用的 Agent\n${agentLines.join("\n")}\n\n## 当前可用模型\n${modelLines.join("\n")}\n`;
}
