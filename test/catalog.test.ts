import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	buildModelCatalog,
	formatCatalogLine,
	getSupportedThinkingLevels,
	resolveModel,
	resolveRuntimeModel,
	type ModelCatalogContext,
} from "../src/catalog.ts";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import { buildModelInfoBootstrapSection, buildRoutingSection } from "../src/routing-context.ts";
import type { AgentDefinition, AgentRegistry, CatalogEntry, ConfigSnapshot, ModelInfo } from "../src/types.ts";

function makeModel(
	provider: string,
	id: string,
	options: { reasoning?: boolean; input?: string[]; thinkingLevelMap?: Record<string, string | null> } = {},
): Model<Api> {
	return {
		provider, id, name: id, api: "openai-completions", baseUrl: "https://example.invalid",
		input: options.input ?? ["text"], reasoning: options.reasoning ?? true,
		contextWindow: 128000, maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...(options.thinkingLevelMap ? { thinkingLevelMap: options.thinkingLevelMap } : {}),
	} as unknown as Model<Api>;
}

function makeContext(
	available: Model<Api>[],
	scopedModels: Array<{ model: Model<Api>; thinkingLevel?: "low" | "high" }> = [],
): ModelCatalogContext {
	return { modelRegistry: { getAvailable: () => available }, scopedModels } as unknown as ModelCatalogContext;
}

function info(model = "p/text-only", thinking: ModelInfo["thinking"] = "low", overrides: Partial<ModelInfo> = {}): ModelInfo {
	return {
		model, thinking, difficulty: "L1", label: `${model.slice(model.indexOf("/") + 1)}-${thinking}`,
		modalities: ["text"], signatureCapabilities: [], ...overrides,
	};
}

function makeAgent(name: string): AgentDefinition {
	return { name, description: `${name} description`, systemPrompt: `${name} prompt`, source: "built-in", filePath: `${name}.md`, ignoredDirectives: [] };
}

function configAt(cwd: string, scopedAgents?: string[]): ConfigSnapshot {
	return {
		version: 1,
		execution: { maxTasksPerCall: 8, maxConcurrency: 4, taskTimeoutSec: 900, agentScope: "user", confirmProjectAgents: true },
		...(scopedAgents !== undefined ? { scopedAgents } : {}),
		paths: getConfigPaths(cwd, path.join(cwd, "agent")),
	};
}

function writeProjectModelInfo(config: ConfigSnapshot, ctx: ModelCatalogContext): void {
	const selected = ctx.modelRegistry.getAvailable().find((candidate) =>
		ctx.scopedModels.some((scoped) => `${scoped.model.provider}/${scoped.model.id}` === `${candidate.provider}/${candidate.id}`),
	);
	assert.ok(selected);
	const label = `${selected.id}-low`;
	fs.mkdirSync(path.dirname(config.paths.projectModelInfo), { recursive: true });
	fs.writeFileSync(config.paths.projectModelInfo, `version = 2
[models."${label}"]
model = "${selected.provider}/${selected.id}"
thinking = "low"
difficulty = "L0"
label = "${label}"
modalities = ["text","image"]
`);
}

test("catalog is one entry per exact configured model + thinking combination", () => {
	const model = makeModel("p", "org/text-only");
	const infos = {
		"text-only-low": info("p/org/text-only", "low"),
		"text-only-high": info("p/org/text-only", "high", { difficulty: "L2" }),
		"orphan-model-low": info("p/orphan-model"),
	};
	const catalog = buildModelCatalog(makeContext([model]), infos);
	assert.equal(catalog.length, 2);
	assert.deepEqual(catalog.map((entry) => entry.info.thinking), ["low", "high"]);
	assert.equal(resolveModel(makeContext([model]), "p/org/text-only", "high", infos).entry?.info.difficulty, "L2");
	assert.match(resolveModel(makeContext([model]), "p/org/text-only", "medium", infos).error ?? "", /Exact model \+ thinking/);
});

test("scope restricts base models only and runtime thinking remains authoritative", () => {
	const first = makeModel("p", "first");
	const second = makeModel("p", "second");
	const unavailableButScoped = makeModel("p", "unavailable");
	const ctx = makeContext([first, second], [
		{ model: second, thinkingLevel: "high" }, { model: unavailableButScoped },
	]);
	const infos = { "first-low": info("p/first"), "second-low": info("p/second") };
	assert.deepEqual(buildModelCatalog(ctx, infos).map((entry) => entry.key), ["p/second"]);
	assert.ok(buildModelCatalog(ctx, infos)[0]?.thinkingLevels.includes("low"));
	assert.equal(resolveRuntimeModel(ctx, "p/second").entry?.id, "second");
	assert.match(resolveModel(ctx, "p/first", "low", infos).error ?? "", /not available/);
});

test("supported thinking levels follow Pi reasoning and thinkingLevelMap semantics", () => {
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "plain", { reasoning: false })), ["off"]);
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "default")), ["off", "minimal", "low", "medium", "high"]);
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "mapped", {
		thinkingLevelMap: { low: "light", xhigh: null, max: "maximum" },
	})), ["off", "minimal", "low", "medium", "high", "max"]);
});

test("catalog lines show exact combination fields and modality intersection only", () => {
	const model = makeModel("p", "text-only", { input: ["text"], thinkingLevelMap: { xhigh: null } });
	const entry = buildModelCatalog(makeContext([model]), {
		"text-only-low": info("p/text-only", "low", {
			modalities: ["text", "image", "audio"], signatureCapabilities: ["图片识别", "代码审查"],
		}),
		"text-only-xhigh": info("p/text-only", "xhigh"),
	})[0];
	assert.ok(entry);
	const line = formatCatalogLine(entry);
	assert.match(line, /^model=p\/text-only \| thinking=low \| difficulty=L1 \| label=text-only-low \|/);
	assert.match(line, /thinking_supported=off,minimal,low,medium,high/);
	assert.match(line, /modalities=text \|/);
	assert.match(line, /signature_capabilities=图片识别,代码审查/);
	assert.doesNotMatch(line, /modalities=[^|]*(?:image|audio)/);
	assert.doesNotMatch(line, /billing|size=|strengths=|excluded=|note=|thinking_levels/);
	assert.equal(buildModelCatalog(makeContext([model]), {
		"text-only-xhigh": info("p/text-only", "xhigh"),
	}).length, 0);
});

test("missing user file gives v2 skill guidance without guessed semantics", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-bootstrap-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const ignored = makeModel("p", "ignored");
	const selected = makeModel("p", "org/selected", { input: ["text", "image"] });
	const ctx = makeContext([ignored, selected], [{ model: selected }]);
	const section = buildModelInfoBootstrapSection(config, ctx);
	assert.ok(section);
	assert.match(section, /\/skill:sharp-write-model-info/);
	assert.ok(section.includes(config.paths.userModelInfo));
	assert.match(section, /p\/org\/selected/);
	assert.doesNotMatch(section, /p\/ignored/);
	assert.match(section, /version = 2/);
	assert.doesNotMatch(section, /billing_type|size =|strengths|excluded_tasks|thinking_levels|notes/);
	assert.doesNotMatch(section, /difficulty =/);
	writeProjectModelInfo(config, ctx);
	const projectOnly = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent"), projectTrusted: true });
	assert.equal(projectOnly.error, undefined);
	assert.equal(fs.existsSync(config.paths.userModelInfo), false);
	assert.equal(buildModelCatalog(ctx, projectOnly.modelInfos).length, 1);
	assert.equal(buildModelInfoBootstrapSection(config, ctx, projectOnly.modelInfos), undefined);
	assert.match(buildModelInfoBootstrapSection(config, ctx) ?? "", /当前没有可委派候选/);
	fs.mkdirSync(path.dirname(config.paths.userModelInfo), { recursive: true });
	fs.writeFileSync(config.paths.userModelInfo, "version = 2\n", "utf8");
	assert.equal(buildModelInfoBootstrapSection(config, ctx), undefined);
});

test("routing section includes L0 and signature-first downward routing rules", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config = configAt(cwd, ["coder"]);
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")], ["explore", makeAgent("explore")]]), diagnostics: [] };
	const entry: CatalogEntry = {
		provider: "kimi-coding", id: "k3.1-pro", key: "kimi-coding/k3.1-pro", contextWindow: 32000,
		input: ["text", "image"], reasoning: true, thinkingLevels: ["low", "high"],
		info: info("kimi-coding/k3.1-pro", "high", { difficulty: "L2", modalities: ["text", "image"], signatureCapabilities: ["图片识别"] }),
	};
	const section = buildRoutingSection(config, registry, [entry]);
	assert.match(section, /L0/);
	assert.match(section, /简单信息检索与获取/);
	assert.match(section, /日志筛选与统计/);
	assert.match(section, /文本翻译/);
	assert.match(section, /L0.*thinking=off|thinking=off.*L0/);
	assert.match(section, /k3.1-pro-high/);
	assert.match(section, /label.*原样/);
	assert.match(section, /不要调用交互式 `\/scoped-agents`/);
	assert.match(section, /不要调用交互式 `\/scoped-models`/);
	assert.match(section, /- coder \(built-in\)/);
	assert.doesNotMatch(section, /- explore \(built-in\)/);
	assert.match(section, /model=kimi-coding\/k3.1-pro \| thinking=high \| difficulty=L2 \| label=k3.1-pro-high/);
	assert.match(section, /signature_capabilities=图片识别/);
	assert.doesNotMatch(section, /billing=|size=|strengths=|excluded=|note=/);
	const disabled = buildRoutingSection({ ...config, scopedAgents: [] }, registry, []);
	assert.match(disabled, /no agent_type is currently enabled/);
	assert.match(disabled, /no model is currently available/);
});

test("routing section also accepts the live Pi context used by the extension entry", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-live-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const model = makeModel("p", "live");
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")]]), diagnostics: [] };
	const infos = { "live-low": info("p/live") };
	const section = buildRoutingSection(configAt(cwd), registry, makeContext([model]), infos);
	assert.match(section, /model=p\/live \| thinking=low/);
	assert.match(section, /thinking_supported=off,minimal,low,medium,high/);
	assert.match(section, /difficulty=L1/);
});
