import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { buildModelCatalog, formatCatalogLine, type ModelCatalogContext } from "./catalog.ts";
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
): string | undefined {
	if (fs.existsSync(config.paths.userModelInfo)) return undefined;

	const catalog = buildModelCatalog(ctx, {});
	const entries = catalog.map((entry) => [
		`[models.${JSON.stringify(entry.key)}]`,
		`billing_type = ""`,
		`size = ""`,
		`modalities = ${JSON.stringify(entry.input)}`,
		`strengths = []`,
		`excluded_tasks = []`,
		`thinking_levels = ${JSON.stringify(entry.thinkingLevels)}`,
		`notes = ""`,
	].join("\n"));
	const draft = ["version = 1", ...entries].join("\n\n");

	return `# 初始化模型信息文件

用户已授权在文件缺失时自动生成用户级模型信息文件。目标路径：

\`${config.paths.userModelInfo}\`

当前文件不存在。请在本次任务中使用写入工具创建它，内容以以下草稿为基础：

- 保留 Pi 已确认的精确模型 ID、输入模态和思考强度。
- 计费方式、模型规模、擅长任务、不适合任务和补充说明默认留空；只有用户描述或可靠信息已明确时才填写。
- 不要编造价格、参数量、基准测试成绩或模型能力。
- 如果写入工具不可用，把完整 TOML 返回给用户，并说明未写入。
- 写入后告诉用户执行 \`/reload\` 使配置生效。

\`\`\`toml
${draft}
\`\`\``;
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
