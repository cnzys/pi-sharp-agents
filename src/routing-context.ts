import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import { buildModelCatalog, formatCatalogLine, getSupportedThinkingLevels, type ModelCatalogContext } from "./catalog.ts";
import type { AgentRegistry, CatalogEntry, ConfigSnapshot, ModelPoolEntry } from "./types.ts";

const ROUTING_RESOURCE = fileURLToPath(new URL("../resources/routing.md", import.meta.url));

function inline(value: string): string {
	return value.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|").trim();
}

function formatAgentTools(tools: string[] | undefined): string {
	if (tools === undefined) return "default";
	if (tools.length === 0) return "none";
	return tools.map(inline).join(",");
}

function formatRuntimeModelLine(model: Model<Api>): string {
	return `model=${inline(model.provider)}/${inline(model.id)} | input=${model.input.map(inline).join(",")} | thinking_supported=${getSupportedThinkingLevels(model).join(",")}`;
}

export function buildRuntimeModelDirectorySection(ctx: ModelCatalogContext): string {
	const models = ctx.modelRegistry.getAvailable()
		.map((model) => `- ${formatRuntimeModelLine(model)}`)
		.join("\n") || "- none";
	return `## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）
以下目录逐项列出 Pi modelRegistry.getAvailable() 的全部运行时基础模型，不受 scopedModels 或模型池配置限制。它只供配置助手展示和接受候选，不是委派候选，也不能用于绕过委派校验。
${models}`;
}

export function buildConfigurationErrorSection(
	configError: string | undefined,
	ctx: ModelCatalogContext,
): string {
	return `# Sharp Agents

The Agent tool is unavailable because configuration failed: ${configError ?? "not initialized"}

No delegation candidates, including the main Agent fallback, are available until configuration loads successfully.

${buildRuntimeModelDirectorySection(ctx)}`;
}

export function buildModelPoolBootstrapSection(
	config: ConfigSnapshot,
	ctx: ModelCatalogContext,
	modelPoolEntries: Record<string, ModelPoolEntry> = {},
): string | undefined {
	if (fs.existsSync(config.paths.userModelPool)) return undefined;
	// A trusted project-only file can already provide valid candidates.
	if (buildModelCatalog(ctx, modelPoolEntries).length > 0) return undefined;

	const models = ctx.modelRegistry.getAvailable();
	const runtimeLines = models.map((model) => `- ${formatRuntimeModelLine(model)}`);

	return `# 初始化模型池配置文件

用户级文件不存在：\`${config.paths.userModelPool}\`。

当前没有可委派候选。合并后的模型池配置为空时，只有当前主 Agent 的精确模型与思考强度同时满足运行时可用、scope 和 Pi 强度支持要求，才会形成唯一回退候选；只要存在配置条目，就不会启用该回退。

如需增加或固定委派组合，请让用户手动调用 \`/skill:sharp-write-model-pool\`，按模型简写、thinking、difficulty 三列提供目标组合，经全部校验并展示现有配置、目标组合、差异和完整草稿后，按当前结构直接全量重建模型池，不再询问或等待二次确认。运行时直接加载同目录的 \`model-capabilities.toml\`，按完整 \`provider/modelId\` 精确匹配并将标志性能力注入委派目录；该文件由用户维护，配置助手只读取和展示，不得把 \`signature_capabilities\` 写入 \`model_pool.toml\`。不得自行猜测 difficulty 或 signature_capabilities，不得创建看似生效的配置。用户完成写入后执行 \`/reload\`。

以下是完整的 Pi 运行时基础模型目录，仅供配置助手核对。它不受 scope 或模型池配置限制，也不是委派候选：

${runtimeLines.join("\n") || "- none"}`;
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
	modelPoolEntries: Record<string, ModelPoolEntry>,
): string;
export function buildRoutingSection(
	config: ConfigSnapshot,
	registry: AgentRegistry,
	catalogOrContext: CatalogEntry[] | ModelCatalogContext,
	modelPoolEntries: Record<string, ModelPoolEntry> = {},
): string {
	const catalog = Array.isArray(catalogOrContext)
		? catalogOrContext
		: buildModelCatalog(catalogOrContext, modelPoolEntries);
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
		: ["- (none; no configured exact combination or eligible main Agent fallback is currently available)"];
	const runtimeSection = Array.isArray(catalogOrContext)
		? ""
		: `\n\n${buildRuntimeModelDirectorySection(catalogOrContext)}`;

	return `${routing}\n\n## 当前启用的 Agent\n${agentLines.join("\n")}\n\n## 当前可用模型（委派候选）\n${modelLines.join("\n")}\n${runtimeSection}\n`;
}
