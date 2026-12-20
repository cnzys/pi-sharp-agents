import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildModelCatalog, formatCatalogLine, getSupportedThinkingLevels, type ModelCatalogContext } from "./catalog.ts";
import type { AgentRegistry, CatalogEntry, ConfigSnapshot, ModelInfo } from "./types.ts";

const ROUTING_RESOURCE = fileURLToPath(new URL("../resources/routing.md", import.meta.url));

function inline(value: string): string {
	return value.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|").trim();
}

function formatAgentTools(tools: string[] | undefined): string {
	if (tools === undefined) return "default";
	if (tools.length === 0) return "none";
	return tools.map(inline).join(",");
}

export function buildModelInfoBootstrapSection(
	config: ConfigSnapshot,
	ctx: ModelCatalogContext,
	modelInfos: Record<string, ModelInfo> = {},
): string | undefined {
	if (fs.existsSync(config.paths.userModelInfo)) return undefined;
	// A trusted project-only file can already provide valid candidates.
	if (buildModelCatalog(ctx, modelInfos).length > 0) return undefined;

	const models = ctx.modelRegistry.getAvailable().filter((model) => {
		const key = `${model.provider}/${model.id}`;
		return ctx.scopedModels.length === 0 || ctx.scopedModels.some((scoped) => `${scoped.model.provider}/${scoped.model.id}` === key);
	});
	const runtimeLines = models.map((model) =>
		`- ${model.provider}/${model.id} | input=${model.input.join(",")} | thinking_supported=${getSupportedThinkingLevels(model).join(",")}`,
	);

	return `# 初始化模型信息文件

用户级文件不存在：\`${config.paths.userModelInfo}\`。

新建委派要求先配置精确 model + thinking 组合，因此当前没有可委派候选。请让用户手动调用 \`/skill:sharp-write-model-info\`，逐组提供完整模型、思考强度、任务难度和标志性能力，经确认后全量重建 \`version = 2\` 配置。

不得自行猜测 difficulty 或 signature_capabilities，不得创建看似生效的配置。用户完成写入后执行 \`/reload\`。

以下是 Pi 当前可用且位于 scope 内的基础模型，仅供用户填写时核对：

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
	modelInfos: Record<string, ModelInfo>,
): string;
export function buildRoutingSection(
	config: ConfigSnapshot,
	registry: AgentRegistry,
	catalogOrContext: CatalogEntry[] | ModelCatalogContext,
	modelInfos: Record<string, ModelInfo> = {},
): string {
	const catalog = Array.isArray(catalogOrContext)
		? catalogOrContext
		: buildModelCatalog(catalogOrContext, modelInfos);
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
