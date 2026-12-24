import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import { buildModelCatalog, compareCodePoints, formatCatalogLine, getSupportedThinkingLevels, type ModelCatalogContext } from "./catalog.ts";
import type { AgentRegistry, ConfigSnapshot, ModelPoolEntry } from "./types.ts";

const ROUTING_RESOURCE = fileURLToPath(new URL("../resources/routing.md", import.meta.url));
let cachedRoutingSection: string | undefined;

function inline(value: string): string {
	return value
		.replace(/\s*\r?\n\s*/g, " ")
		.replace(/\|/g, "\\|")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.trim();
}

function formatAgentTools(tools: string[] | undefined): string {
	if (tools === undefined) return "default";
	if (tools.length === 0) return "none";
	return tools.map(inline).join(",");
}

function formatRuntimeModelLine(model: Model<Api>): string {
	return `model=${inline(model.provider)}/${inline(model.id)} | input=${model.input.map(inline).join(",")} | thinking_supported=${getSupportedThinkingLevels(model).join(",")}`;
}

export function buildStaticRoutingSection(): string {
	cachedRoutingSection ??= fs.readFileSync(ROUTING_RESOURCE, "utf8").trimEnd();
	return cachedRoutingSection;
}

export function buildAgentDirectorySection(
	config: ConfigSnapshot | undefined,
	registry: AgentRegistry,
): string {
	const enabledNames = config?.scopedAgents === undefined ? undefined : new Set(config.scopedAgents);
	const agents = [...registry.agents.values()]
		.filter((agent) => enabledNames === undefined || enabledNames.has(agent.name))
		.sort((a, b) => compareCodePoints(a.name, b.name));
	const agentLines = agents.length > 0
		? agents.map((agent) =>
			`- ${inline(agent.name)} (${inline(agent.source)}) | tools=${formatAgentTools(agent.tools)} | ${inline(agent.description)}`,
		)
		: ["- (none; no agent_type is currently enabled)"];
	return `## 当前启用的 Agent\n${agentLines.join("\n")}`;
}

function buildModelPoolBootstrapSection(
	config: ConfigSnapshot,
	ctx: ModelCatalogContext,
	modelPoolEntries: Record<string, ModelPoolEntry>,
): string | undefined {
	if (fs.existsSync(config.paths.userModelPool)) return undefined;
	// A trusted project-only file can already provide valid candidates.
	if (buildModelCatalog(ctx, modelPoolEntries).length > 0) return undefined;

	return `## 初始化模型池配置

用户级文件不存在：\`${inline(config.paths.userModelPool)}\`。

当前没有可委派候选。如需增加或固定委派组合，请让用户手动调用 \`/skill:sharp-write-model-pool\`；用户完成写入后执行 \`/reload\`。\`/reload\` 会取消运行中的任务，须等待所有任务结束。完整的 Pi 运行时基础模型目录见 \`sharp_agents_runtime_models\`。`;
}

export function buildModelDirectorySection(
	config: ConfigSnapshot | undefined,
	ctx: ModelCatalogContext,
	modelPoolEntries: Record<string, ModelPoolEntry>,
	configError: string | undefined,
): string {
	const heading = "## 当前可用模型（委派候选）";
	if (!config || configError) {
		return `${heading}

The Agent tool is unavailable because configuration failed: ${inline(configError ?? "not initialized")}

No delegation candidates, including the main Agent fallback, are available until configuration loads successfully.`;
	}

	const catalog = buildModelCatalog(ctx, modelPoolEntries);
	const modelLines = catalog.length > 0
		? catalog.map((entry) => `- ${formatCatalogLine(entry)}`)
		: ["- (none; no configured exact combination or eligible main Agent fallback is currently available)"];
	const bootstrap = buildModelPoolBootstrapSection(config, ctx, modelPoolEntries);
	return `${heading}\n${modelLines.join("\n")}${bootstrap ? `\n\n${bootstrap}` : ""}`;
}

export function buildRuntimeModelDirectorySection(ctx: ModelCatalogContext): string {
	const models = [...ctx.modelRegistry.getAvailable()]
		.sort((a, b) => compareCodePoints(a.provider, b.provider) || compareCodePoints(a.id, b.id))
		.map((model) => `- ${formatRuntimeModelLine(model)}`)
		.join("\n") || "- none";
	return `## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）
以下目录逐项列出 Pi modelRegistry.getAvailable() 的全部运行时基础模型，不受 scopedModels 或模型池配置限制。它只供配置助手展示和接受候选，不是委派候选，也不能用于绕过委派校验。
${models}`;
}
