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
import { buildConfigurationErrorSection, buildModelPoolBootstrapSection, buildRoutingSection } from "../src/routing-context.ts";
import type { AgentDefinition, AgentRegistry, CatalogEntry, ConfigSnapshot, ModelPoolEntry } from "../src/types.ts";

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
	main?: { model: Model<Api>; thinkingLevel: ModelPoolEntry["thinking"] },
): ModelCatalogContext {
	return {
		modelRegistry: { getAvailable: () => available },
		scopedModels,
		...(main ? { model: main.model, thinkingLevel: main.thinkingLevel } : {}),
	} as unknown as ModelCatalogContext;
}

function modelPoolEntry(model = "p/text-only", thinking: ModelPoolEntry["thinking"] = "low", overrides: Partial<ModelPoolEntry> = {}): ModelPoolEntry {
	return {
		model, thinking, level: "M1", label: `${model.slice(model.indexOf("/") + 1)}-${thinking}`,
		modalities: ["text"], tags: [], ...overrides,
	};
}

function makeAgent(name: string): AgentDefinition {
	return { name, description: `${name} description`, systemPrompt: `${name} prompt`, source: "built-in", filePath: `${name}.md`, ignoredDirectives: [] };
}

function configAt(cwd: string, scopedAgents?: string[]): ConfigSnapshot {
	return {
		version: 1,
		execution: { maxTasksPerCall: 8, maxConcurrency: 4, taskTimeoutSec: 900, agentScope: "user", confirmProjectAgents: true },
		subagentExtensions: [],
		modelPoolExclusions: { excludedModels: [], excludedPrefixes: [] },
		...(scopedAgents !== undefined ? { scopedAgents } : {}),
		paths: getConfigPaths(cwd, path.join(cwd, "agent")),
	};
}

function writeProjectModelPoolEntry(config: ConfigSnapshot, ctx: ModelCatalogContext): void {
	const selected = ctx.modelRegistry.getAvailable().find((candidate) =>
		ctx.scopedModels.some((scoped) => `${scoped.model.provider}/${scoped.model.id}` === `${candidate.provider}/${candidate.id}`),
	);
	assert.ok(selected);
	const label = `${selected.id}-low`;
	fs.mkdirSync(path.dirname(config.paths.projectModelPool), { recursive: true });
	fs.writeFileSync(config.paths.projectModelPool, `[models."${label}"]
model = "${selected.provider}/${selected.id}"
thinking = "low"
level = "M0"
label = "${label}"
modalities = ["text","image"]
`);
}

test("catalog is one entry per exact configured model + thinking combination", () => {
	const model = makeModel("p", "org/text-only");
	const modelPoolEntries = {
		"text-only-low": modelPoolEntry("p/org/text-only", "low"),
		"text-only-high": modelPoolEntry("p/org/text-only", "high", { level: "M2" }),
		"orphan-model-low": modelPoolEntry("p/orphan-model"),
	};
	const catalog = buildModelCatalog(makeContext([model]), modelPoolEntries);
	assert.equal(catalog.length, 2);
	assert.ok(catalog.every((entry) => entry.source === "configured"));
	assert.deepEqual(catalog.map((entry) => entry.info.thinking), ["low", "high"]);
	const resolved = resolveModel(makeContext([model]), "p/org/text-only", "high", modelPoolEntries);
	assert.ok(resolved.entry?.source === "configured");
	assert.deepEqual(resolved.entry.info.level, "M2");
	assert.match(resolveModel(makeContext([model]), "p/org/text-only", "medium", modelPoolEntries).error ?? "", /Exact model \+ thinking/);
});

test("scope restricts base models only and runtime thinking remains authoritative", () => {
	const first = makeModel("p", "first");
	const second = makeModel("p", "second");
	const unavailableButScoped = makeModel("p", "unavailable");
	const ctx = makeContext([first, second], [
		{ model: second, thinkingLevel: "high" }, { model: unavailableButScoped },
	]);
	const modelPoolEntries = { "first-low": modelPoolEntry("p/first"), "second-low": modelPoolEntry("p/second") };
	assert.deepEqual(buildModelCatalog(ctx, modelPoolEntries).map((entry) => entry.key), ["p/second"]);
	assert.ok(buildModelCatalog(ctx, modelPoolEntries)[0]?.thinkingLevels.includes("low"));
	assert.equal(resolveRuntimeModel(ctx, "p/second").entry?.id, "second");
	assert.match(resolveModel(ctx, "p/first", "low", modelPoolEntries).error ?? "", /not an available/);
});

test("supported thinking levels follow Pi reasoning and thinkingLevelMap semantics", () => {
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "plain", { reasoning: false })), ["off"]);
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "default")), ["off", "minimal", "low", "medium", "high"]);
	assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "mapped", {
		thinkingLevelMap: { low: "light", xhigh: null, max: "maximum" },
	})), ["off", "minimal", "low", "medium", "high", "max"]);
});

test("runtime-loaded tags appear in exact catalog entries", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-capabilities-catalog-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	fs.mkdirSync(path.dirname(paths.userModelPool), { recursive: true });
	fs.writeFileSync(paths.userModelPool, `[models."text-only-low"]
model = "p/text-only"
thinking = "low"
level = "M1"
label = "text-only-low"
`);
	fs.writeFileSync(paths.userModelTags, '[models."p/text-only"]\ntags = ["图片识别"]\n');
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	const entry = buildModelCatalog(makeContext([makeModel("p", "text-only")]), loaded.modelPoolEntries)[0];
	assert.ok(entry);
	assert.match(formatCatalogLine(entry), /tags=图片识别/);
});

test("catalog lines show exact configured field order and modality intersection only", () => {
	const model = makeModel("p", "text-only", { input: ["text"], thinkingLevelMap: { xhigh: null } });
	const entry = buildModelCatalog(makeContext([model]), {
		"text-only-low": modelPoolEntry("p/text-only", "low", {
			level: "M2", modalities: ["text", "image", "audio"], tags: ["图片识别", "代码审查"],
		}),
		"text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
	})[0];
	assert.ok(entry);
	const line = formatCatalogLine(entry);
	assert.equal(
		line,
		"model=p/text-only | thinking=low | source=configured | level=M2 | label=text-only-low | context=128000 | thinking_supported=off,minimal,low,medium,high | modalities=text | tags=图片识别,代码审查",
	);
	assert.deepEqual(line.split(" | ").map((field) => field.slice(0, field.indexOf("="))), [
		"model", "thinking", "source", "level", "label", "context", "thinking_supported", "modalities", "tags",
	]);
	assert.doesNotMatch(line, /billing|size=|strengths=|excluded=|note=|thinking_levels/);

	const emptyTags = formatCatalogLine(buildModelCatalog(makeContext([makeModel("p", "text-only")]), {
		"text-only-low": modelPoolEntry("p/text-only", "low"),
	})[0]!);
	assert.ok(emptyTags.endsWith(" | tags="));
	assert.equal(buildModelCatalog(makeContext([model]), {
		"text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
	}).length, 0);
});

test("catalog lines render scalar model combination level", () => {
	const model = makeModel("p", "combo-level");
	const entry = buildModelCatalog(makeContext([model]), {
		"combo-level-high": modelPoolEntry("p/combo-level", "high", { level: "M2" }),
	})[0];
	assert.ok(entry);
	assert.match(formatCatalogLine(entry), /source=configured \| level=M2 \| label=combo-level-high/);
});

test("missing user file gives current-structure skill guidance without guessed semantics", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-bootstrap-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const ignored = makeModel("p", "ignored");
	const selected = makeModel("p", "org/selected", { input: ["text", "image"] });
	const ctx = makeContext([ignored, selected], [{ model: selected }]);
	const section = buildModelPoolBootstrapSection(config, ctx);
	assert.ok(section);
	assert.match(section, /\/skill:sharp-write-model-pool/);
	assert.ok(section.includes(config.paths.userModelPool));
	assert.match(section, /p\/org\/selected/);
	assert.match(section, /p\/ignored/);
	assert.match(section, /完整的 Pi 运行时基础模型目录/);
	assert.ok(section.includes("按模型简写、thinking、单个模型组合等级三列提供目标组合（模型池字段为 `level`）"));
	assert.ok(section.includes("无可执行已配置组合（空池或全孤立）"));
	assert.match(section, /只要至少一个已配置组合可执行，就不会启用该回退/);
	assert.match(section, /运行时直接加载同目录的 `model-tag\.toml`，按完整 `provider\/modelId` 精确匹配并将标签注入委派目录/);
	assert.match(section, /不得把 `tags` 写入 `model_pool\.toml`/);
	assert.ok(section.includes("不得自行猜测模型等级或 tags，不得创建看似生效的配置"));
	assert.doesNotMatch(section, /自动填入/);
	assert.doesNotMatch(section, /逐组提供完整模型、思考强度、任务难度和标志性能力/);
	assert.doesNotMatch(section, /version\s*=|\bv1\b|\bv2\b|migrat/i);
	assert.doesNotMatch(section, /billing_type|size =|strengths|excluded_tasks|thinking_levels|notes/);
	assert.doesNotMatch(section, /difficulty =/);
	assert.equal(section.includes("difficulty ="), false);
	assert.doesNotMatch(section, /经确认后/);
	assert.match(section, /直接全量重建模型池，不再询问或等待二次确认/);
	writeProjectModelPoolEntry(config, ctx);
	const projectOnly = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent"), projectTrusted: true });
	assert.equal(projectOnly.error, undefined);
	assert.equal(fs.existsSync(config.paths.userModelPool), false);
	assert.equal(buildModelCatalog(ctx, projectOnly.modelPoolEntries).length, 1);
	assert.equal(buildModelPoolBootstrapSection(config, ctx, projectOnly.modelPoolEntries), undefined);
	assert.match(buildModelPoolBootstrapSection(config, ctx) ?? "", /当前没有可委派候选/);
	fs.mkdirSync(path.dirname(config.paths.userModelPool), { recursive: true });
	fs.writeFileSync(config.paths.userModelPool, "", "utf8");
	assert.equal(buildModelPoolBootstrapSection(config, ctx), undefined);
});

test("routing section includes model routing and mandatory delegation workflow rules", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const config = configAt(cwd, ["coder"]);
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")], ["explore", makeAgent("explore")]]), diagnostics: [] };
	const entry: CatalogEntry = {
		provider: "kimi-coding", id: "k3.1-pro", key: "kimi-coding/k3.1-pro", contextWindow: 32000,
		input: ["text", "image"], reasoning: true, thinkingLevels: ["low", "high"],
		info: modelPoolEntry("kimi-coding/k3.1-pro", "high", { level: "M2", modalities: ["text", "image"], tags: ["图片识别"] }),
		source: "configured",
	};
	const section = buildRoutingSection(config, registry, [entry]);
	for (const required of [
		"level=M2",
		"## 按标签与模型等级选择组合",
		"模型组合等级",
		"选择顺序：Mn 同级优先 → 就近向上 → 就近向下",
		"T3 任务无 M3 候选时依次尝试 M2、M1、M0",
		"T0 -> T1 -> T2 -> T3",
		"简单信息检索与获取",
		"日志筛选与统计",
		"文本翻译",
	]) {
		assert.ok(section.includes(required), `Missing routing contract text: ${required}`);
	}
	const t0Line = section.split("\n").find((line) => line.includes("T0") && line.includes("简单信息检索与获取")) ?? "";
	assert.ok(t0Line, "Missing T0 row with simple retrieval examples");
	for (const item of ["简单信息检索与获取", "日志筛选与统计", "文本翻译"]) {
		assert.ok(t0Line.includes(item), `T0 row missing ${item}`);
	}
	assert.ok(section.split("\n").some((line) => line.includes("T0") && line.includes("thinking=off")), "T0 guidance must mention thinking=off");
	assert.match(section, /k3.1-pro-high/);
	assert.match(section, /任务标题/);
	assert.match(section, /不要.*模型池.*label/);
	assert.match(section, /不要调用交互式 `\/scoped-agents`/);
	assert.match(section, /不要调用交互式 `\/scoped-models`/);
	assert.match(section, /- coder \(built-in\)/);
	assert.doesNotMatch(section, /- explore \(built-in\)/);
	assert.ok(section.includes("tags=图片识别"));
	assert.ok(section.includes("- model=kimi-coding/k3.1-pro | thinking=high | source=configured | level=M2 | label=k3.1-pro-high | context=32000 | thinking_supported=low,high | modalities=text,image | tags=图片识别"));
	const candidateDirectory = section.split("## 当前可用模型（委派候选）")[1] ?? "";
	assert.ok(!candidateDirectory.includes("max_supported_task_difficulty="), "Candidate directory must not contain legacy difficulty field");
	assert.equal(section.includes("signature_capabilit"), false);
	assert.equal(section.includes(["model", "capabilities"].join("-")), false);
	assert.equal(section.includes("difficulty=L1,L2"), false);
	assert.doesNotMatch(section, /billing=|size=|strengths=|excluded=|note=/);
	assert.match(section, /凡是不确定内容需要核实，都必须委派/);
	assert.match(section, /代码库、日志和本地资料探索委派 `explore`/);
	assert.match(section, /外部资料调研必须委派/);
	assert.match(section, /只有当前已定义且启用的类型中没有具备相应工具的合适专业类型时，才使用 `generalist`/);
	assert.doesNotMatch(section, /explore[^\n]*只有[^\n]*`read`[^\n]*`grep`|不能承担外部资料调研|不得承担外部资料调研/);
	assert.match(section, /`tools=`/);
	assert.match(section, /不得交给 `explore` 或由你亲自调研/);
	assert.match(section, /不得因为任务小、修改少或看似直接而亲自探索或调研/);
	assert.match(section, /修改任务默认按 `explore` → `Worker` → `reviewer` → 主 Agent 交付执行报告/);
	assert.match(section, /用户 ↔ Explore（方案\/提问澄清）→ Worker 并行或分批执行 → Reviewer 携带 Explore 方案审核/);
	assert.match(section, /不再由你亲自制定方案替代 `explore`/);
	assert.match(section, /不得因信息看似充分或已有局部事实而跳过 `explore`/);
	assert.doesNotMatch(section, /已有信息足以确定方案/);
	assert.match(section, /不得因为任务小而由你亲自修改/);
	assert.match(section, /“Worker”是 `coder`、`documentalist` 等工作 subagent 的统称，不是新的 agent_type/);
	assert.match(section, /`agent_type` 必须填写精确的 `coder`、`documentalist` 等已启用类型，严禁传 `agent_type="Worker"`/);
	assert.match(section, /请求你“替我询问用户”/);
	assert.match(section, /必须代为向用户询问（有 `ask_user_question` 工具时优先使用结构化提问），不得自行替用户做需求决策/);
	assert.match(section, /拿到用户答复后必须 resume 原 `explore` 的 `agent_id` 把答复完整带回/);
	assert.match(section, /直到 `explore` 给出明确的最终执行方案/);
	assert.match(section, /尽可能将大任务拆成多个独立小任务交给多个 Worker subagent 并行执行，但不要为了拆分而拆分/);
	assert.match(section, /每个小任务尽可能独立：职责与文件边界清晰、无共享可变状态、无同批文件冲突、无前后输出依赖/);
	assert.match(section, /彼此独立的子任务放在同一 `subagent_arr` 并行派发；有依赖或会修改同一文件的子任务必须分批串行执行/);
	assert.match(section, /所有修改完成并由 Worker 自检后必须委派 `reviewer` 审核/);
	assert.match(section, /不以文件数量、任务难度或实现 agent 已自检为由省略/);
	assert.match(section, /首次审核必须新建 `reviewer` 并单独成批调用/);
	assert.match(section, /在 prompt 中提供 Explore 最终方案原文文件的绝对路径（取 Explore 定稿轮 Agent 工具返回结果中的 `output_file` 字段值）与关键验收摘要/);
	assert.match(section, /同轮合并 `subagent_arr` 规则的例外/);
	assert.match(section, /主 Agent 的自检或最终验收不能替代独立评审/);
	assert.match(section, /按问题归属 resume 之前执行修改的原 Worker/);
	assert.match(section, /Worker 修复完成后，再 resume 原 `reviewer`，沿用其上下文并附本轮修复说明/);
	assert.match(section, /同一批次不得重复 resume 同一个 `agent_id`/);
	assert.match(section, /只有 Reviewer 明确给出“审核通过”结论后，你才能向用户交付任务执行报告（包含完成内容、改动摘要、验证与评审结论、遗留问题等）/);
	assert.match(section, /同一独立任务的后续零碎探索、同角色改动和复审，必须优先 resume/);
	assert.match(section, /必填的 `subagent_arr`/);
	assert.match(section, /create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段/);
	assert.match(section, /精确空串/);
	assert.match(section, /绝不自动新建/);
	assert.doesNotMatch(section, /旧式顶层/);
	const examples = [...section.matchAll(/```json\n([\s\S]*?)```/g)].map((match) =>
		JSON.parse(match[1]!) as { subagent_arr: Array<Record<string, unknown>> },
	);
	assert.equal(examples.length, 2);
	for (const example of examples) {
		assert.deepEqual(Object.keys(example), ["subagent_arr"]);
		assert.equal(example.subagent_arr.length, 1);
		const task = example.subagent_arr[0]!;
		assert.deepEqual(Object.keys(task).sort(), ("resume" in task
			? ["mode", "label", "resume", "prompt"]
			: ["mode", "label", "agent_type", "prompt", "model", "thinking"]).sort());
		if (!("resume" in task)) assert.notEqual(task.agent_type, "Worker");
	}
	assert.match(section, /只有全新独立任务，或后文失败处理规则要求新建时，才新建相应 subagent/);
	assert.match(section, /`reviewer` 发现问题时，必须 resume 原实现 agent 修复，再 resume 原 `reviewer` 复审/);
	assert.match(section, /修改 `SKILL\.md`、`\.doc\/` 下的 Markdown 文档.*必须委派 `documentalist`/);
	assert.match(section, /`coder` 只负责源代码、测试和运行配置/);
	assert.match(section, /混合任务必须拆分给 `coder` 与 `documentalist`/);
	assert.match(section, /纯文档任务不要创建 `coder`/);
	assert.match(section, /纯读取、检索、解释、日志统计和只读调研请求只进行只读委派/);
	assert.match(section, /不创建 Worker 或实现 agent，也不为了形式追加 `reviewer`/);
	assert.match(section, /在收到 `explore` 的事实结果后直接汇总、作出必要解释并回答，不创建 Worker，也不追加 `reviewer` 复核/);
	assert.doesNotMatch(section, /拿到 `explore` 的结果后，直接根据这些事实汇总、作出必要解释并回答/);
	assert.doesNotMatch(section, /判断是否真的需要委派/);
	assert.doesNotMatch(section, /需要独立代码评审时/);
	const disabled = buildRoutingSection({ ...config, scopedAgents: [] }, registry, []);
	assert.match(disabled, /no agent_type is currently enabled/);
	assert.match(disabled, /no configured exact combination or eligible main Agent fallback/);
});

test("routing section also accepts the live Pi context used by the extension entry", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-live-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const model = makeModel("p", "live");
	const outsideScope = makeModel("p", "outside-scope", { input: ["text", "image"] });
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")]]), diagnostics: [] };
	const modelPoolEntries = { "live-low": modelPoolEntry("p/live") };
	const section = buildRoutingSection(
		configAt(cwd),
		registry,
		makeContext([model, outsideScope], [{ model }]),
		modelPoolEntries,
	);
	assert.match(section, /model=p\/live \| thinking=low \| source=configured/);
	assert.match(section, /thinking_supported=off,minimal,low,medium,high/);
	assert.match(section, /level=M1/);
	assert.match(section, /当前可用模型（委派候选）/);
	const runtimeDirectory = section.split("## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）")[1];
	assert.ok(runtimeDirectory);
	assert.match(runtimeDirectory, /model=p\/outside-scope \| input=text,image/);
	assert.match(runtimeDirectory, /不是委派候选/);
	const delegationDirectory = section.split("## 当前可用模型（委派候选）")[1]?.split("## Pi 运行时基础模型目录")[0];
	assert.ok(delegationDirectory);
	assert.doesNotMatch(delegationDirectory, /outside-scope/);
	assert.doesNotMatch(delegationDirectory, /max_supported_task_difficulty=/);
});

test("empty model_pool exposes only the main Agent's exact supported combination", () => {
	const main = makeModel("p", "org/main", { input: ["text", "image"] });
	const other = makeModel("p", "other");
	const ctx = makeContext([main, other], [], { model: main, thinkingLevel: "high" });
	const catalog = buildModelCatalog(ctx, {});
	assert.equal(catalog.length, 1);
	const entry = catalog[0];
	assert.ok(entry);
	assert.equal(entry.source, "main-agent-fallback");
	assert.equal(entry.key, "p/org/main");
	assert.equal(entry.info.thinking, "high");
	assert.equal(entry.info.label, "org/main-high");
	assert.deepEqual(entry.info.modalities, ["text", "image"]);
	assert.equal("difficulty" in entry.info, false);
	assert.equal("level" in entry.info, false);
	assert.equal("tags" in entry.info, false);
	assert.equal(resolveModel(ctx, "p/org/main", "high", {}).entry?.source, "main-agent-fallback");
	assert.match(resolveModel(ctx, "p/org/main", "medium", {}).error ?? "", /eligible main Agent fallback/);
	assert.match(resolveModel(ctx, "p/other", "high", {}).error ?? "", /p\/other \+ high/);

	const line = formatCatalogLine(entry);
	assert.match(line, /source=main-agent-fallback/);
	assert.match(line, /label=org\/main-high/);
	assert.match(line, /modalities=text,image/);
	assert.doesNotMatch(line, /level=|tags=|max_supported_task_difficulty=/);
});

test("main Agent fallback requires complete, available, scoped and thinking-compatible runtime state", () => {
	const main = makeModel("p", "main");
	const other = makeModel("p", "other");
	const eligible = { model: main, thinkingLevel: "high" as const };
	assert.equal(buildModelCatalog(makeContext([main], [], eligible), {}).length, 1);
	assert.equal(buildModelCatalog(makeContext([main]), {}).length, 0);
	const noThinking = makeContext([main], [], eligible);
	delete noThinking.thinkingLevel;
	assert.equal(buildModelCatalog(noThinking, {}).length, 0);
	assert.equal(buildModelCatalog(makeContext([main], [{ model: other }], eligible), {}).length, 0);
	assert.equal(buildModelCatalog(makeContext([other], [], eligible), {}).length, 0);
	const plain = makeModel("p", "main", { reasoning: false });
	assert.equal(buildModelCatalog(makeContext([plain], [], { model: plain, thinkingLevel: "high" }), {}).length, 0);
	assert.equal(resolveModel(makeContext([plain], [], { model: plain, thinkingLevel: "high" }), "p/main", "high", {}).entry, undefined);
});

test("an executable configured candidate disables main fallback even when the main combination is unconfigured", () => {
	const main = makeModel("p", "main");
	const other = makeModel("p", "other");
	const ctx = makeContext([main, other], [], { model: main, thinkingLevel: "high" });
	const modelPoolEntries = {
		"other-low": modelPoolEntry("p/other", "low"),
		"orphan-low": modelPoolEntry("p/orphan", "low"),
	};
	const catalog = buildModelCatalog(ctx, modelPoolEntries);
	assert.deepEqual(catalog.map((entry) => [entry.key, entry.source]), [["p/other", "configured"]]);
	assert.equal(resolveModel(ctx, "p/main", "high", modelPoolEntries).entry, undefined);
	assert.equal(resolveModel(ctx, "p/other", "low", modelPoolEntries).entry?.source, "configured");
});

test("nonempty all-orphan model pools fall back only to the exact main combination for each orphan reason", async (t) => {
	const main = makeModel("p", "main");
	const unavailable = makeModel("p", "unavailable");
	const scopedOut = makeModel("p", "scoped-out");
	const plain = makeModel("p", "plain", { reasoning: false });
	const scenarios: Array<{
		name: string;
		ctx: ModelCatalogContext;
		pool: Record<string, ModelPoolEntry>;
		orphanModel: string;
		orphanThinking: ModelPoolEntry["thinking"];
	}> = [
		{
			name: "model unregistered",
			ctx: makeContext([main], [], { model: main, thinkingLevel: "high" }),
			pool: { "unregistered-low": modelPoolEntry("p/unregistered", "low") },
			orphanModel: "p/unregistered",
			orphanThinking: "low",
		},
		{
			name: "model unavailable",
			ctx: {
				modelRegistry: { getAvailable: () => [main], getAll: () => [main, unavailable] },
				scopedModels: [],
				model: main,
				thinkingLevel: "high",
			} as unknown as ModelCatalogContext,
			pool: { "unavailable-low": modelPoolEntry("p/unavailable", "low") },
			orphanModel: "p/unavailable",
			orphanThinking: "low",
		},
		{
			name: "out of scope",
			ctx: makeContext([main, scopedOut], [{ model: main }], { model: main, thinkingLevel: "high" }),
			pool: { "scoped-out-low": modelPoolEntry("p/scoped-out", "low") },
			orphanModel: "p/scoped-out",
			orphanThinking: "low",
		},
		{
			name: "thinking unsupported",
			ctx: makeContext([main, plain], [], { model: main, thinkingLevel: "high" }),
			pool: { "plain-low": modelPoolEntry("p/plain", "low") },
			orphanModel: "p/plain",
			orphanThinking: "low",
		},
	];
	for (const scenario of scenarios) {
		await t.test(scenario.name, () => {
			const catalog = buildModelCatalog(scenario.ctx, scenario.pool);
			assert.equal(catalog.length, 1);
			const entry = catalog[0];
			assert.ok(entry);
			assert.equal(entry.source, "main-agent-fallback");
			assert.equal(entry.key, "p/main");
			assert.equal(entry.info.thinking, "high");
			assert.equal(formatCatalogLine(entry).includes("level="), false);
			assert.equal(resolveModel(scenario.ctx, "p/main", "high", scenario.pool).entry?.source, "main-agent-fallback");
			assert.equal(resolveModel(scenario.ctx, "p/main", "low", scenario.pool).entry, undefined);
			assert.equal(resolveModel(scenario.ctx, "p/other", "high", scenario.pool).entry, undefined);
			assert.equal(resolveModel(scenario.ctx, scenario.orphanModel, scenario.orphanThinking, scenario.pool).entry, undefined);
		});
	}
});

test("all-orphan pools do not fall back when the main combination fails scope, availability or thinking support", () => {
	const main = makeModel("p", "main");
	const other = makeModel("p", "other");
	const plainMain = makeModel("p", "plain-main", { reasoning: false });
	const orphanPool = { "orphan-low": modelPoolEntry("p/orphan", "low") };

	const unavailableCtx = makeContext([], [], { model: main, thinkingLevel: "high" });
	assert.deepEqual(buildModelCatalog(unavailableCtx, orphanPool), []);
	assert.equal(resolveModel(unavailableCtx, "p/main", "high", orphanPool).entry, undefined);

	const outOfScopeCtx = makeContext([main, other], [{ model: other }], { model: main, thinkingLevel: "high" });
	const outOfScopePool = { "other-xhigh": modelPoolEntry("p/other", "xhigh") };
	assert.deepEqual(buildModelCatalog(outOfScopeCtx, outOfScopePool), []);
	assert.equal(resolveModel(outOfScopeCtx, "p/main", "high", outOfScopePool).entry, undefined);

	const unsupportedCtx = makeContext([plainMain], [], { model: plainMain, thinkingLevel: "high" });
	const unsupportedPool = { "plain-main-low": modelPoolEntry("p/plain-main", "low") };
	assert.deepEqual(buildModelCatalog(unsupportedCtx, unsupportedPool), []);
	assert.equal(resolveModel(unsupportedCtx, "p/plain-main", "high", unsupportedPool).entry, undefined);
});

test("live routing marks the empty-configuration fallback without inventing routing metadata", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-fallback-routing-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const main = makeModel("p", "main", { input: ["text", "image"] });
	const registry: AgentRegistry = { agents: new Map([["coder", makeAgent("coder")]]), diagnostics: [] };
	const section = buildRoutingSection(
		configAt(cwd),
		registry,
		makeContext([main], [], { model: main, thinkingLevel: "low" }),
		{},
	);
	assert.match(section, /source=main-agent-fallback/);
	assert.match(section, /label=main-low/);
	const candidateDirectory = section.split("## 当前可用模型（委派候选）")[1]?.split("## Pi 运行时基础模型目录")[0];
	assert.ok(candidateDirectory);
	assert.doesNotMatch(candidateDirectory, /level=|max_supported_task_difficulty=|tags=/);
	assert.match(candidateDirectory, /source=main-agent-fallback \| label=main-low/);
	const orphanSection = buildRoutingSection(
		configAt(cwd),
		registry,
		makeContext([main, makeModel("p", "other")], [], { model: main, thinkingLevel: "low" }),
		{ "orphan-xhigh": modelPoolEntry("p/missing", "xhigh") },
	);
	const orphanCandidateDirectory = orphanSection.split("## 当前可用模型（委派候选）")[1]?.split("## Pi 运行时基础模型目录")[0];
	assert.ok(orphanCandidateDirectory?.includes("source=main-agent-fallback"));
	assert.ok(!orphanCandidateDirectory?.includes("level="));
});

test("configuration error section preserves the full runtime directory without delegation candidates", () => {
	const main = makeModel("p", "main", { input: ["text", "image"] });
	const outsideScope = makeModel("p", "outside-scope");
	const ctx = makeContext(
		[main, outsideScope],
		[{ model: main }],
		{ model: main, thinkingLevel: "high" },
	);
	const section = buildConfigurationErrorSection("model_pool contains an invalid field", ctx);
	assert.match(section, /Agent tool is unavailable because configuration failed: model_pool contains an invalid field/);
	assert.match(section, /No delegation candidates, including the main Agent fallback, are available/);
	assert.match(section, /## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）/);
	assert.match(section, /model=p\/main \| input=text,image/);
	assert.match(section, /model=p\/outside-scope \| input=text/);
	assert.match(section, /不是委派候选/);
	assert.doesNotMatch(section, /## 当前可用模型（委派候选）/);
	assert.doesNotMatch(section, /source=main-agent-fallback|source=configured/);
});
