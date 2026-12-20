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
	type ModelCatalogContext,
} from "../src/catalog.ts";
import { getConfigPaths } from "../src/config.ts";
import { buildRoutingSection } from "../src/routing-context.ts";
import type { AgentDefinition, AgentRegistry, CatalogEntry, ConfigSnapshot, ModelEvaluation } from "../src/types.ts";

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

function evaluation(overrides: Partial<ModelEvaluation> = {}): ModelEvaluation {
	return {
		billingType: "api",
		size: "small",
		modalities: ["text"],
		difficulties: ["L1"],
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

test("catalog merges evaluations by the exact full provider/modelId key", () => {
	const slashModel = makeModel("provider-a", "org/small-model");
	const plainModel = makeModel("provider-b", "plain");
	const evaluations = {
		"provider-a/org/small-model": evaluation({ size: "large" }),
		"org/small-model": evaluation({ size: "small" }),
		"orphan/model": evaluation(),
	};
	const catalog = buildModelCatalog(makeContext([slashModel, plainModel]), evaluations);
	assert.equal(catalog.length, 2);
	assert.equal(catalog[0]?.key, "provider-a/org/small-model");
	assert.equal(catalog[0]?.evaluation?.size, "large");
	assert.equal(catalog[1]?.key, "provider-b/plain");
	assert.equal(catalog[1]?.evaluation, undefined);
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
	assert.match(resolveModel(ctx, "p/first", { "p/first": evaluation() }).error ?? "", /not available/);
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
		"p/text-only": evaluation({
			modalities: ["text", "image", "audio"],
			thinkingLevels: ["off", "xhigh", "max"],
			notes: "first line\nsecond | line",
		}),
	})[0];
	assert.ok(entry);
	const line = formatCatalogLine(entry);
	assert.match(line, /modalities=text \|/);
	assert.doesNotMatch(line, /modalities=[^|]*image/);
	assert.doesNotMatch(line, /modalities=[^|]*audio/);
	assert.match(line, /thinking=off \|/);
	assert.doesNotMatch(line, /thinking=[^|]*(?:xhigh|max)/);
	assert.match(line, /note=first line second \\\| line/);
	const missing = buildModelCatalog(makeContext([model]), {})[0];
	assert.ok(missing);
	assert.match(formatCatalogLine(missing), /evaluation=missing/);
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
		evaluation: evaluation(),
	};
	const section = buildRoutingSection(config, registry, [entry]);
	assert.match(section, /日志探索只负责/);
	assert.match(section, /- coder \(built-in\)/);
	assert.doesNotMatch(section, /- explore \(built-in\)/);
	assert.match(section, /- p\/org\/model \| context=32000/);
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
	const section = buildRoutingSection(config, registry, makeContext([model]), { "p/live": evaluation() });
	assert.match(section, /- p\/live \|/);
	assert.match(section, /billing=api/);
});
