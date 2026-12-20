import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { parse } from "smol-toml";
import {
	buildModelCatalog,
	formatCatalogLine,
	getSupportedThinkingLevels,
	resolveModel,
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
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		input: options.input ?? ["text"],
		reasoning: options.reasoning ?? true,
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		...(options.thinkingLevelMap ? { thinkingLevelMap: options.thinkingLevelMap } : {}),
	} as unknown as Model<Api>;
}

function makeContext(
	available: Model<Api>[],
	scopedModels: Array<{ model: Model<Api>; thinkingLevel?: "low" | "high" }> = [],
): ModelCatalogContext {
	return {
		modelRegistry: { getAvailable: () => available },
		scopedModels,
	} as unknown as ModelCatalogContext;
}

function info(overrides: Partial<ModelInfo> = {}): ModelInfo {
	return {
		billingType: "api",
		size: "small",
		modalities: ["text"],
		strengths: ["检索"],
		excludedTasks: [],
		thinkingLevels: ["off", "low"],
		notes: "small model",
		...overrides,
	};
}

function makeAgent(name: string): AgentDefinition {
	return {
		name,
		description: `${name} description`,
		systemPrompt: `${name} prompt`,
		source: "built-in",
		filePath: `${name}.md`,
		ignoredDirectives: [],
	};
}

test("catalog merges model info by the exact full provider/modelId key", () => {
	const slashModel = makeModel("provider-a", "org/small-model");
	const plainModel = makeModel("provider-b", "plain");
	const modelInfos = {
		"provider-a/org/small-model": info({ size: "large" }),
		"org/small-model": info({ size: "small" }),
		"orphan/model": info(),
	};
	const catalog = buildModelCatalog(makeContext([slashModel, plainModel]), modelInfos);
	assert.equal(catalog.length, 2);
	assert.equal(catalog[0]?.key, "provider-a/org/small-model");
	assert.equal(catalog[0]?.info?.size, "large");
	assert.equal(catalog[1]?.key, "provider-b/plain");
	assert.equal(catalog[1]?.info, undefined);
	assert.equal(catalog.some((entry) => entry.key === "orphan/model"), false);
});

test("scoped models restrict candidates without restricting explicit thinking levels", () => {
	const first = makeModel("p", "first");
	const second = makeModel("p", "second");
	const unavailableButScoped = makeModel("p", "unavailable");
	const ctx = makeContext(
		[first, second],
		[
			{ model: second, thinkingLevel: "high" },
			{ model: unavailableButScoped },
		],
	);
	const catalog = buildModelCatalog(ctx, {});
	assert.deepEqual(catalog.map((entry) => entry.key), ["p/second"]);
	assert.ok(catalog[0]?.thinkingLevels.includes("low"));
	assert.ok(catalog[0]?.thinkingLevels.includes("high"));
	assert.equal(resolveModel(ctx, "p/second", {}).entry?.id, "second");
	assert.match(resolveModel(ctx, "second", {}).error ?? "", /not available/);
	assert.match(resolveModel(ctx, "p/sec", {}).error ?? "", /not available/);
	assert.match(resolveModel(ctx, "p/first", { "p/first": info() }).error ?? "", /not available/);
});

test("supported thinking levels follow Pi reasoning and thinkingLevelMap semantics", () => {
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "plain", { reasoning: false })), ["off"]);
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "default")), ["off", "minimal", "low", "medium", "high"]);
	assert.deepEqual(
		getSupportedThinkingLevels(makeModel("p", "mapped", {
			thinkingLevelMap: { low: "light", xhigh: null, max: "maximum" },
		})),
		["off", "minimal", "low", "medium", "high", "max"],
	);
});

test("catalog lines keep Pi technical capabilities authoritative", () => {
	const model = makeModel("p", "text-only", {
		input: ["text"],
		thinkingLevelMap: { xhigh: null },
	});
	const entry = buildModelCatalog(makeContext([model]), {
		"p/text-only": info({
			modalities: ["text", "image", "audio"],
			thinkingLevels: ["off", "xhigh", "max"],
			notes: "first line\nsecond | line",
		}),
	})[0];
	assert.ok(entry);
	const line = formatCatalogLine(entry);
	assert.match(line, /context=128000 \| thinking_supported=off,minimal,low,medium,high \|/);
	assert.match(line, /modalities=text \|/);
	assert.doesNotMatch(line, /modalities=[^|]*image/);
	assert.doesNotMatch(line, /modalities=[^|]*audio/);
	assert.doesNotMatch(line, /difficulty=/);
	assert.doesNotMatch(line, /difficulties=/);
	assert.match(line, /thinking=off \|/);
	assert.doesNotMatch(line, /thinking=[^|]*(?:xhigh|max)/);
	assert.match(line, /note=first line second \\\| line/);
	const missing = buildModelCatalog(makeContext([model]), {})[0];
	assert.ok(missing);
	assert.match(formatCatalogLine(missing), /thinking_supported=off,minimal,low,medium,high/);
	assert.match(formatCatalogLine(missing), /info=missing/);
});

test("model info bootstrap prompts only while the user file is missing", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-bootstrap-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const ignored = makeModel("p", "ignored");
	const selected = makeModel("p", "org/selected", {
		input: ["text", "image"],
		thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh" },
	});
	const ctx = makeContext([ignored, selected], [{ model: selected }]);

	const section = buildModelInfoBootstrapSection(config, ctx);
	assert.ok(section);
	assert.match(section, /初始化模型信息文件/);
	assert.match(section, /用户已授权/);
	assert.ok(section.includes(config.paths.userModelInfo));
	assert.match(section, /p\/org\/selected/);
	assert.doesNotMatch(section, /p\/ignored/);
	assert.match(section, /billing_type = ""/);
	assert.match(section, /size = ""/);
	assert.match(section, /modalities = \["text","image"\]/);
	assert.match(section, /thinking_levels = \["low","medium","high","xhigh"\]/);

	const draft = section.match(/```toml\n([\s\S]*?)\n```/)?.[1];
	assert.ok(draft);
	const parsed = parse(draft) as any;
	assert.equal(parsed.version, 1);
	assert.deepEqual(parsed.models["p/org/selected"].strengths, []);
	assert.deepEqual(parsed.models["p/org/selected"].excluded_tasks, []);
	assert.equal(parsed.models["p/org/selected"].notes, "");

	fs.mkdirSync(path.dirname(config.paths.userModelInfo), { recursive: true });
	fs.writeFileSync(config.paths.userModelInfo, "version = 1\n", "utf8");
	assert.equal(buildModelInfoBootstrapSection(config, ctx), undefined);
});

test("routing section appends only enabled agents and candidate models", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config: ConfigSnapshot = {
		version: 1,
		execution: {
			maxTasksPerCall: 8,
			maxConcurrency: 4,
			taskTimeoutSec: 900,
			agentScope: "user",
			confirmProjectAgents: true,
		},
		scopedAgents: ["coder"],
		paths: getConfigPaths(cwd, path.join(cwd, "agent")),
	};
	const registry: AgentRegistry = {
		agents: new Map([
			["coder", makeAgent("coder")],
			["explore", makeAgent("explore")],
		]),
		diagnostics: [],
	};
	const entry: CatalogEntry = {
		provider: "p",
		id: "org/model",
		key: "p/org/model",
		contextWindow: 32000,
		input: ["text"],
		reasoning: true,
		thinkingLevels: ["off", "low"],
		info: info(),
	};
	const section = buildRoutingSection(config, registry, [entry]);
	assert.match(section, /日志探索只负责/);
	assert.match(section, /subagent 不得继续委派/);
	assert.match(section, /- coder \(built-in\)/);
	assert.doesNotMatch(section, /- explore \(built-in\)/);
	assert.match(section, /- p\/org\/model \| context=32000 \| thinking_supported=off,low \|/);
	assert.match(section, /不要假设 `off` 一定受支持/);
	assert.doesNotMatch(section, /orphan\/model/);

	const disabled = buildRoutingSection({ ...config, scopedAgents: [] }, registry, []);
	assert.match(disabled, /no agent_type is currently enabled/);
	assert.doesNotMatch(disabled, /- coder \(built-in\)/);
	assert.match(disabled, /no model is currently available/);
});

test("routing section also accepts the live Pi context used by the extension entry", () => {
	const model = makeModel("p", "live");
	const config: ConfigSnapshot = {
		version: 1,
		execution: {
			maxTasksPerCall: 8,
			maxConcurrency: 4,
			taskTimeoutSec: 900,
			agentScope: "user",
			confirmProjectAgents: true,
		},
		paths: getConfigPaths(process.cwd(), path.join(os.tmpdir(), "unused-sharp-agent")),
	};
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")]]), diagnostics: [] };
	const section = buildRoutingSection(config, registry, makeContext([model]), { "p/live": info() });
	assert.match(section, /- p\/live \|/);
	assert.match(section, /thinking_supported=off,minimal,low,medium,high/);
	assert.match(section, /billing=api/);
});
