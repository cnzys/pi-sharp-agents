import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";
import { parse } from "smol-toml";

test("sharp-review-standard keeps its directory, name, and code/document/mixed review scope", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-review-standard/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /^name: sharp-review-standard$/m);
	assert.match(skill, /本标准用于事后检查一组代码、文档或混合改动/);
	assert.match(skill, /代码或运行配置的实现方式/);
	assert.match(skill, /文档准确性与一致性/);
	assert.match(skill, /混合改动还要检查代码与文档是否同步/);
});

test("sharp-help has matching identity and allows model invocation", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-help/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /^name: sharp-help$/m);
	assert.match(skill, /^disable-model-invocation: false$/m);
});

test("sharp-help retains core delegation guidance and links real references", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-help/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /主 Agent 负责理解需求、拆分独立任务并选择路由/);
	assert.match(skill, /精确的 `agent_type`/);
	assert.match(skill, /`Agent` 工具负责校验这些参数/);
	assert.match(skill, /子 agent 不得继续委派/);
	assert.match(skill, /resume 必须提供根据本轮任务重新生成的 `label`，并沿用创建时的 agent 定义快照、工具、模型和 thinking。/);
	assert.match(skill, /`\/skill:sharp-write-model-pool`/);
	assert.match(skill, /`\/reload`/);

	const references = [...skill.matchAll(/`(references\/[a-z0-9-]+\.md)`/g)].map((match) => match[1]);
	assert.deepEqual([...new Set(references)].sort(), [
		"references/agents-and-skills.md",
		"references/configuration.md",
	]);
	for (const reference of new Set(references)) {
		assert.equal(fs.existsSync(new URL(`../skills/sharp-help/${reference}`, import.meta.url)), true, reference);
	}
});

test("sharp-help delegation examples and boundary guidance match the array-only tool contract", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-help/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /`subagent_arr` 是必填调用参数/);
	assert.match(skill, /create 项禁止非空 `resume`/);
	assert.match(skill, /精确空串/);
	assert.match(skill, /绝不自动新建/);
	assert.doesNotMatch(skill, /旧式顶层/);
	const examples = [...skill.matchAll(/```json\n([\s\S]*?)```/g)].map((match) =>
		JSON.parse(match[1]!) as { subagent_arr: Array<Record<string, unknown>> },
	);
	assert.equal(examples.length, 2);
	for (const example of examples) {
		assert.deepEqual(Object.keys(example), ["subagent_arr"]);
		assert.equal(example.subagent_arr.length, 1);
		const task = example.subagent_arr[0]!;
		assert.deepEqual(Object.keys(task).sort(), ("resume" in task
			? ["label", "resume", "prompt"]
			: ["label", "agent_type", "prompt", "model", "thinking"]).sort());
	}
});

test("sharp-help references cover configuration and every built-in agent and packaged skill", () => {
	const configuration = fs.readFileSync(new URL("../skills/sharp-help/references/configuration.md", import.meta.url), "utf8");
	assert.match(configuration, /<agent-dir>\/sharp-agents\/model_pool\.toml/);
	assert.match(configuration, /<agent-dir>\/sharp-agents\/model-capabilities\.toml/);
	assert.match(configuration, /项目条目使用不同 label 时，作为新条目加入/);
	assert.match(configuration, /空 `scopedModels` 表示不限制基础模型/);
	assert.match(configuration, /目标组合输入只接受模型简写、thinking、difficulty 三列/);

	const agentsAndSkills = fs.readFileSync(new URL("../skills/sharp-help/references/agents-and-skills.md", import.meta.url), "utf8");
	assert.match(agentsAndSkills, /## 恰好五个内置 agent_type/);
	for (const name of ["coder", "explore", "reviewer", "documentalist", "generalist"]) {
		assert.ok(agentsAndSkills.includes("| `" + name + "` |"), name);
	}
	assert.match(agentsAndSkills, /## 四个随包 skill/);
	for (const name of ["sharp-log-exploration", "sharp-review-standard", "sharp-write-model-pool", "sharp-help"]) {
		assert.ok(agentsAndSkills.includes("| `" + name + "` |"), name);
	}
});

test("sharp-help exposes reload cancellation and draining requirements through automatically loadable documents", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-help/SKILL.md", import.meta.url), "utf8");
	const configuration = fs.readFileSync(new URL("../skills/sharp-help/references/configuration.md", import.meta.url), "utf8");
	assert.ok([skill, configuration].some((document) =>
		/`\/reload`[^\n]*会取消所有排队和运行中的任务/.test(document)
		&& (
			/先等待所有排队和运行中的任务结束，再执行 `\/reload`/.test(document)
			|| /`\/reload`[^\n]*执行前必须等待这些任务结束/.test(document)
		)
	));
});

test("sharp-write-model-pool reads exact base-model capabilities and accepts only three input columns", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /^name: sharp-write-model-pool$/m);
	assert.match(skill, /^disable-model-invocation: true$/m);
	assert.match(skill, /三列依次是模型简写、单值思考强度和逗号分隔的一个或多个任务难度，不接受第四列或手动能力列表/);
	assert.match(skill, /difficulty = \["L1", "L2"\]/);
	assert.match(skill, /TOML 旧标量写法 `difficulty = "L1"` 不再有效/);
	assert.match(skill, /输入必须恰好有三列/);
	assert.match(skill, /随后使用 TOML 解析器读取 `model-capabilities\.toml`/);
	assert.match(skill, /表键必须是完整 `provider\/modelId`，只做大小写敏感的精确匹配/);
	assert.match(skill, /同一模型的所有 thinking 组合继承同一个数组/);
});

test("sharp-write-model-pool displays capabilities and writes them without changing their source file", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /逐项展示模型简写、完整 `provider\/modelId`、Pi 支持的思考强度、输入模态和从 `model-capabilities\.toml` 得到的 `signature_capabilities`/);
	assert.match(skill, /没有条目、文件不存在或数组为空时也必须显示 `\[\]`/);
	assert.match(skill, /能力来源为 `<agent-dir>\/sharp-agents\/model-capabilities\.toml`/);
	assert.match(skill, /`signature_capabilities` 必须逐字段等于 `model-capabilities\.toml` 中该完整 `provider\/modelId` 的数组/);
	assert.match(skill, /同一模型的全部 thinking 组合使用同一数组/);
	assert.match(skill, /不得从用户输入或旧模型池补充能力/);
	assert.match(skill, /只写这个文件，不创建或修改 `model-candidates\.toml`、`model-capabilities\.toml`/);
	assert.match(skill, /全量重建时不得创建、改写或删除它/);
});

test("sharp-write-model-pool preserves full-rebuild and pre-confirmation safety contracts", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /这是全量重建，不是增量更新：未列出的旧组合会在确认后删除/);
	assert.match(skill, /确认前不备份、不写入/);
	assert.match(skill, /展示完整草稿和与现有文件的差异，再次确认后才执行写入/);
});

test("sharp-write-model-pool stops on invalid capabilities and protects writes with backup and atomic recovery", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /非法 TOML、未知顶层字段、未知条目字段、非完整模型表键、字段类型错误、非法字符串或任何读取失败都必须明确报错并停止，不得写入 `model_pool\.toml`/);
	assert.match(skill, /保存现有文件的原始字节/);
	assert.match(skill, /将完整草稿写入同目录临时文件，刷新后关闭，再用原子重命名替换目标文件/);
	assert.match(skill, /重新读取目标文件并解析 TOML；失败时从备份原子恢复/);
	assert.match(skill, /任何不一致都恢复备份并报告错误/);
	assert.match(skill, /备份失败、临时文件写入失败、重命名失败、TOML 解析失败或语义比对失败时，不报告成功/);
	assert.match(skill, /尽力恢复备份并再次读取确认/);
});

test("model-capabilities example parses with the project TOML parser and has exact capabilities", () => {
	const example = parse(
		fs.readFileSync(new URL("../examples/model-capabilities.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, { signature_capabilities?: unknown }> };
	assert.deepEqual(Object.keys(example), ["models"]);
	assert.ok(example.models);
	assert.deepEqual(Object.keys(example.models), ["kimi-coding/k3.1-pro"]);
	const entry = example.models["kimi-coding/k3.1-pro"];
	assert.ok(entry);
	assert.deepEqual(Object.keys(entry), ["signature_capabilities"]);
	assert.deepEqual(entry.signature_capabilities, ["图片识别"]);
});

test("model_pool example has valid exact combinations and inherits base-model capabilities", () => {
	type ModelPoolEntry = {
		model: string;
		thinking: string;
		difficulty: string[];
		label: string;
		modalities: string[];
		signature_capabilities: string[];
	};
	const example = parse(
		fs.readFileSync(new URL("../examples/model_pool.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, ModelPoolEntry> };
	assert.deepEqual(Object.keys(example), ["models"]);
	assert.ok(example.models);
	assert.deepEqual(Object.keys(example.models).sort(), ["k3.1-pro-high", "k3.1-pro-low", "small-model-low"]);

	const sortedFields = ["difficulty", "label", "modalities", "model", "signature_capabilities", "thinking"];
	for (const [key, entry] of Object.entries(example.models)) {
		assert.deepEqual(Object.keys(entry).sort(), sortedFields, key);
		assert.equal(typeof entry.model, "string", key);
		assert.match(entry.model, /^[^/]+\/.+/, key);
		assert.ok(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(entry.thinking), key);
		assert.ok(Array.isArray(entry.difficulty) && entry.difficulty.length > 0, key);
		assert.equal(new Set(entry.difficulty).size, entry.difficulty.length, key);
		assert.ok(entry.difficulty.every((value) => ["L0", "L1", "L2", "L3"].includes(value)), key);
		assert.equal(entry.label, key);
		assert.equal(key, `${entry.model.slice(entry.model.indexOf("/") + 1)}-${entry.thinking}`);
		assert.ok(Array.isArray(entry.modalities), key);
		assert.ok(entry.modalities.every((value) => typeof value === "string" && value.length > 0), key);
		assert.ok(Array.isArray(entry.signature_capabilities), key);
		assert.ok(entry.signature_capabilities.every((value) => typeof value === "string" && value.length > 0), key);
	}
	const combinations = Object.values(example.models).map((entry) => `${entry.model}\0${entry.thinking}`);
	assert.equal(new Set(combinations).size, combinations.length);

	const low = example.models["k3.1-pro-low"];
	const high = example.models["k3.1-pro-high"];
	assert.ok(low);
	assert.ok(high);
	assert.equal(low.model, "kimi-coding/k3.1-pro");
	assert.equal(low.thinking, "low");
	assert.equal(high.model, low.model);
	assert.equal(high.thinking, "high");

	const capabilities = parse(
		fs.readFileSync(new URL("../examples/model-capabilities.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, { signature_capabilities?: unknown }> };
	const expected = capabilities.models?.["kimi-coding/k3.1-pro"]?.signature_capabilities;
	assert.deepEqual(expected, ["图片识别"]);
	assert.deepEqual(low.signature_capabilities, expected);
	assert.deepEqual(high.signature_capabilities, expected);
});
