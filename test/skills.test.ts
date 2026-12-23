import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { loadSkillsFromDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";

const execFileAsync = promisify(execFile);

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
	assert.match(skill, /create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段/);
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
			? ["mode", "label", "resume", "prompt"]
			: ["mode", "label", "agent_type", "prompt", "model", "thinking"]).sort());
	}
});

test("sharp-help references cover configuration and every built-in agent and packaged skill", () => {
	const configuration = fs.readFileSync(new URL("../skills/sharp-help/references/configuration.md", import.meta.url), "utf8");
	assert.match(configuration, /<agent-dir>\/sharp-agents\/model_pool\.toml/);
	assert.match(configuration, /<agent-dir>\/sharp-agents\/model-tag\.toml/);
	assert.match(configuration, /项目条目使用不同 label 时，作为新条目加入/);
	assert.match(configuration, /空 `scopedModels` 表示不限制基础模型/);
	assert.ok(configuration.includes("目标组合输入只接受模型简写、thinking、单个模型组合等级三列"));
	assert.ok(configuration.includes('level = "M2"'));

	const agentsAndSkills = fs.readFileSync(new URL("../skills/sharp-help/references/agents-and-skills.md", import.meta.url), "utf8");
	assert.match(agentsAndSkills, /## 恰好五个内置 agent_type/);
	for (const name of ["coder", "explore", "reviewer", "documentalist", "generalist"]) {
		assert.ok(agentsAndSkills.includes("| `" + name + "` |"), name);
	}
	assert.match(agentsAndSkills, /## 四个随包 skill/);
	for (const name of ["sharp-log-exploration", "sharp-write-model-pool", "sharp-help", "sharp-write-model-calibrate"]) {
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

test("sharp-write-model-pool accepts only three input columns with scalar model level and tag source", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /^name: sharp-write-model-pool$/m);
	assert.match(skill, /^disable-model-invocation: true$/m);
	assert.ok(skill.includes("三列依次是模型简写、单值思考强度和单个模型组合等级，不接受第四列或手动标签列表"));
	assert.ok(skill.includes("第三列使用 `M2` 这样的单个模型组合等级"));
	assert.ok(skill.includes('level = "M2"'));
	assert.ok(skill.includes("只接受 `M0`、`M1`、`M2`、`M3` 之一"));
	assert.match(skill, /输入必须恰好有三列/);
	assert.ok(skill.includes("目标组合输入只接受模型简写、thinking、单个模型组合等级三列"));

	assert.match(skill, /模型排除配置位于 `<agent-dir>\/sharp-agents\/config\.toml` 的 `\[model_pool\]` 表/);
	assert.match(skill, /本 skill 只读取 `config\.toml`，不创建或修改它/);
	assert.match(skill, /`excluded_models` 对完整 `provider\/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider\/modelId` 使用 `startsWith` 前缀匹配/);
	assert.match(skill, /随后使用 TOML 解析器读取 `model-tag\.toml`/);
	assert.match(skill, /表键必须是完整 `provider\/modelId`，只做大小写敏感的精确匹配/);

	assert.doesNotMatch(skill, /逗号分隔的一个或多个任务难度/);
	assert.doesNotMatch(skill, /difficulty = \[/);
	assert.doesNotMatch(skill, new RegExp(["model", "capabilities"].join("-")));
	assert.doesNotMatch(skill, /signature_capabilit/);
	assert.doesNotMatch(skill, new RegExp(["model", "excluded"].join("-")));
});

test("sharp-write-model-pool displays tags without writing them into the model pool or changing source files", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /逐项展示模型简写、完整 `provider\/modelId`、Pi 支持的思考强度、输入模态和从 `model-tag\.toml` 得到的 `tags`/);
	assert.match(skill, /没有条目、文件不存在或数组为空时也必须显示 `\[\]`/);
	assert.match(skill, /标签来源为 `<agent-dir>\/sharp-agents\/model-tag\.toml`/);
	assert.match(skill, /标签只记录确有区分度的标签/);
	assert.match(skill, /不写入 `model_pool\.toml`/);
	assert.match(skill, /不得输出 `tags`/);
	assert.match(skill, /只写这个文件，不创建或修改 `config\.toml`、`model-tag\.toml`/);
	assert.match(skill, /全量重建时不得创建、改写或删除它/);
	assert.ok(skill.includes("现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty` 或旧 `L0`–`L3` 值时不符合当前结构，必须停止并提示用户先手动迁移"));
});

const legacyModelPoolWriteFlow = /确认之?后(?:才|再)?(?:执行)?写入|确认前[^。\n]*(?:不写入|不得写入|不备份)|备份并原子写入|恢复备份|从备份(?:原子)?恢复/;

test("sharp-write-model-pool preserves full-rebuild and validated direct-overwrite flow", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /这是全量重建，不是增量更新：未列出的旧组合会[^\n]*删除/);
	assert.match(skill, /用户只要求查看、讨论或草稿时不写入/);
	assert.match(skill, /等待用户在下一条普通消息中提供完整目标组合/);
	assert.match(skill, /不调用 `ask_user_question`/);

	const orderedSteps = [
		/全部校验通过后/,
		/展示已读取的现有配置/,
		/展示完整目标组合/,
		/新增、保留和删除差异/,
		/生成并展示完整草稿和与现有文件的差异/,
		/将完整 TOML 草稿直接覆盖写入目标 `model_pool\.toml`/,
	];
	let offset = 0;
	for (const step of orderedSteps) {
		const match = step.exec(skill.slice(offset));
		assert.ok(match, `Missing or out-of-order direct-overwrite step: ${step}`);
		offset += match.index + match[0]!.length;
	}

	assert.match(skill, /不再(?:向用户)?询问或等待二次确认/);
	assert.match(skill, /展示[^\n]*不构成(?:等待确认的|确认)分支/);
	assert.doesNotMatch(skill, legacyModelPoolWriteFlow);
});

test("sharp-write-model-pool stops on invalid capabilities and forbids backups, any temporary files, and atomic renames", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /非法 TOML、未知顶层字段、未知条目字段、非完整模型表键、字段类型错误、非法字符串或任何读取失败都必须明确报错并停止，不得写入 `model_pool\.toml`/);
	assert.match(skill, /不得创建备份/);
	assert.match(skill, /不得创建(?:任何)?临时文件/);
	assert.match(skill, /不得执行原子重命名/);
});

test("sharp-write-model-pool verifies every written field and reports direct-overwrite failures honestly", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /重新读取目标文件/);
	assert.match(skill, /使用 TOML 解析器解析完整内容/);

	const comparison = skill.match(/逐字段语义比对：([^\n]+)/);
	assert.ok(comparison, "Missing the post-write semantic comparison instruction");
	const comparedFields = comparison[1]!;
	for (const field of ["`model`", "`thinking`", "`level`", "`label`", "`modalities`", "表键", "组合唯一性", "label 唯一性"]) {
		assert.ok(comparedFields.includes(field), `Post-write comparison must cover ${field}`);
	}
	assert.ok(!comparedFields.includes("`difficulty`"), "Post-write comparison must not use the retired difficulty field");
	assert.ok(!comparedFields.includes("max_supported_task_difficulty"), "Post-write comparison must not use the retired level field");
	assert.ok(comparedFields.includes("`level` 是单值字符串，必须精确相等"));
	assert.match(comparedFields, /每个模型池条目不含 `tags` 或其他额外字段/);
	assert.doesNotMatch(skill, /必须比对整个数组/);
	assert.match(comparedFields, /任何不一致都[^\n]*报告失败/);

	const failureSection = skill.split("### 6. 失败处理")[1];
	assert.ok(failureSection, "Missing direct-overwrite failure handling");
	for (const stage of ["直接覆盖写入", "写后重新读取", "TOML 解析", "语义比对"]) {
		assert.match(failureSection, new RegExp(`${stage}[^\\n]*失败时，不报告成功`), `${stage} failures must not report success`);
	}
	for (const detail of ["目标文件的完整实际路径", "失败阶段", "需要用户手动处理的事项"]) {
		assert.ok(failureSection.includes(detail), `Failure reporting must include ${detail}`);
	}
	assert.match(failureSection, /不得声称[^。\n]*原子性/);
	assert.match(failureSection, /不得声称[^。\n]*能够恢复/);

	const outcomeGuidance = failureSection.match(/失败后的目标文件可能([^。]+)。/);
	assert.ok(outcomeGuidance, "Missing failure-state reporting based on the actual read result");
	const outcomes = outcomeGuidance[1]!;
	for (const outcome of ["保持原状", "缺失", "只含部分内容", "状态未知"]) {
		assert.ok(outcomes.includes(outcome), `Failure handling must account for ${outcome}`);
	}
	assert.match(outcomes, /根据实际重新读取结果报告/);
	assert.match(outcomes, /无法读取时明确说明状态未知/);
});

test("sharp-write-model-pool direct-overwrite contract stays synchronized across documentation", () => {
	const documents = [
		["README.md", "../README.md"],
		["agents-and-skills.md", "../skills/sharp-help/references/agents-and-skills.md"],
		["configuration.md", "../skills/sharp-help/references/configuration.md"],
	] as const;
	for (const [name, path] of documents) {
		const document = fs.readFileSync(new URL(path, import.meta.url), "utf8");
		assert.match(document, /直接覆盖写入 `model_pool\.toml`/, name);
		assert.match(document, /写后[^。\n]*重新读取[^。\n]*解析[^。\n]*语义比对/, name);
		assert.match(document, /不再询问或等待二次确认/, name);
		assert.doesNotMatch(document, legacyModelPoolWriteFlow, name);
	}
});

test("user workflow documents stay consistent on Explore, Worker and Reviewer handoffs", () => {
	const documents = [
		["SKILL.md", "../skills/sharp-help/SKILL.md"],
		["agents-and-skills.md", "../skills/sharp-help/references/agents-and-skills.md"],
		["README.md", "../README.md"],
	] as const;

	for (const [name, path] of documents) {
		const document = fs.readFileSync(new URL(path, import.meta.url), "utf8");
		assert.match(document, /替我询问用户/, `${name}: Explore asks main Agent to ask the user`);
		assert.match(
			document,
			/主(?: Agent|模型)[^\n。]*(?:代 Explore 向用户询问|代为向用户询问)[^\n。]*resume 原 `explore`/,
			`${name}: main Agent asks on Explore's behalf and resumes original Explore`,
		);
		assert.match(
			document,
			/首次[^\n。]*reviewer[^\n。]*(?:附上|附)[^\n。]*Explore [^\n。]*方案/,
			`${name}: first Reviewer receives the Explore plan`,
		);
		assert.match(
			document,
			/resume 原 Worker[^\n。]*再 resume 原 `?reviewer`?[^\n。]*复审/,
			`${name}: resume original Worker then original Reviewer`,
		);
		assert.match(document, /审核通过后[^\n。]*交付[^\n。]*执行报告/, `${name}: deliver report only after approval`);
		assert.match(document, /单独成批/, `${name}: first Reviewer runs in its own batch`);
		assert.match(document, /output_file/, `${name}: references persisted Explore output file`);

		assert.doesNotMatch(document, /代用户询问|代问用户/, name);
		const workerTypeClaims = document.matchAll(
			/["'`]?agent_type["'`]?\s*(?:[:=]|为|是|填写为?)\s*["'`]?Worker\b/g,
		);
		for (const claim of workerTypeClaims) {
			const claimIndex = claim.index ?? 0;
			const lineStart = document.lastIndexOf("\n", claimIndex) + 1;
			const beforeClaim = document.slice(lineStart, claimIndex);
			assert.match(beforeClaim, /严禁|不得|禁止|不要|不能/, `${name}: Worker agent_type mention must be a prohibition`);
		}
	}
});

test("model-tag example parses with the project TOML parser and has exact tags", () => {
	const example = parse(
		fs.readFileSync(new URL("../examples/model-tag.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, { tags?: unknown }> };
	assert.deepEqual(Object.keys(example), ["models"]);
	assert.ok(example.models);
	assert.deepEqual(Object.keys(example.models), ["kimi-coding/k3.1-pro"]);
	const entry = example.models["kimi-coding/k3.1-pro"];
	assert.ok(entry);
	assert.deepEqual(Object.keys(entry), ["tags"]);
	assert.deepEqual(entry.tags, ["图片识别"]);
});

test("model_pool example has valid exact combinations and scalar model levels without tags", () => {
	type ModelPoolExampleEntry = {
		model: string;
		thinking: string;
		level: string;
		label: string;
		modalities: string[];
	};
	const example = parse(
		fs.readFileSync(new URL("../examples/model_pool.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, ModelPoolExampleEntry> };
	assert.deepEqual(Object.keys(example), ["models"]);
	assert.ok(example.models);
	assert.deepEqual(Object.keys(example.models).sort(), ["k3.1-pro-high", "k3.1-pro-low", "small-model-low"]);

	const sortedFields = ["label", "level", "modalities", "model", "thinking"];
	for (const [key, entry] of Object.entries(example.models)) {
		assert.deepEqual(Object.keys(entry).sort(), sortedFields, key);
		assert.equal(typeof entry.model, "string", key);
		assert.match(entry.model, /^[^/]+\/.+/, key);
		assert.ok(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(entry.thinking), key);
		assert.ok(["M0", "M1", "M2", "M3"].includes(entry.level), key);
		assert.equal(entry.label, key);
		assert.equal(key, `${entry.model.slice(entry.model.indexOf("/") + 1)}-${entry.thinking}`);
		assert.ok(Array.isArray(entry.modalities), key);
		assert.ok(entry.modalities.every((value) => typeof value === "string" && value.length > 0), key);
		assert.equal(Object.prototype.hasOwnProperty.call(entry, "tags"), false, key);
	}
	assert.deepEqual(
		Object.fromEntries(Object.entries(example.models).map(([key, entry]) => [key, entry.level])),
		{ "k3.1-pro-high": "M2", "k3.1-pro-low": "M1", "small-model-low": "M0" },
	);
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
	assert.notEqual(low.level, high.level);

	const tags = parse(
		fs.readFileSync(new URL("../examples/model-tag.toml", import.meta.url), "utf8"),
		{ unsafeKeyBehaviour: "throw" },
	) as { models?: Record<string, { tags?: unknown }> };
	assert.deepEqual(tags.models?.["kimi-coding/k3.1-pro"]?.tags, ["图片识别"]);
	assert.equal(Object.prototype.hasOwnProperty.call(low, "tags"), false);
	assert.equal(Object.prototype.hasOwnProperty.call(high, "tags"), false);
});

test("all packaged skill directories follow sharp-* naming and frontmatter identity rules", () => {
	const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
	const directoryNames = fs.readdirSync(skillsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	for (const expected of ["sharp-help", "sharp-log-exploration", "sharp-write-model-pool", "sharp-write-model-calibrate"]) {
		assert.ok(directoryNames.includes(expected), `Missing packaged skill directory ${expected}`);
	}

	const names: string[] = [];
	for (const directoryName of directoryNames) {
		const skillPath = `${skillsDir}/${directoryName}/SKILL.md`;
		assert.equal(fs.existsSync(skillPath), true, `Missing SKILL.md in ${directoryName}`);
		const { frontmatter } = parseFrontmatter(fs.readFileSync(skillPath, "utf8"));
		assert.equal(frontmatter.name, directoryName, `${directoryName}: frontmatter name must match directory`);
		assert.equal(typeof frontmatter.name, "string");
		assert.match(frontmatter.name as string, /^sharp-[a-z0-9]+(?:-[a-z0-9]+)*$/);
		names.push(frontmatter.name as string);
	}
	assert.equal(new Set(names).size, names.length, "Skill frontmatter names must be unique");
});

test("Pi loads packaged skills without diagnostics and preserves model invocation settings", () => {
	const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
	const directoryNames = fs.readdirSync(skillsDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort();
	const result = loadSkillsFromDir({ dir: skillsDir, source: "local" });
	assert.deepEqual(result.diagnostics, []);
	assert.equal(result.skills.length, directoryNames.length);
	assert.deepEqual(result.skills.map((skill) => skill.name).sort(), directoryNames);

	const byName = new Map(result.skills.map((skill) => [skill.name, skill]));
	assert.equal(byName.get("sharp-write-model-pool")?.disableModelInvocation, true);
	assert.equal(byName.get("sharp-help")?.disableModelInvocation, false);
	assert.equal(byName.get("sharp-log-exploration")?.disableModelInvocation, false);
	assert.equal(byName.get("sharp-write-model-calibrate")?.disableModelInvocation, false);
});

test("sharp-log-exploration declares explicit frontmatter identity and model invocation", () => {
	const content = fs.readFileSync(new URL("../skills/sharp-log-exploration/SKILL.md", import.meta.url), "utf8");
	const { frontmatter } = parseFrontmatter(content);
	assert.equal(frontmatter.name, "sharp-log-exploration");
	assert.equal(Object.prototype.hasOwnProperty.call(frontmatter, "disable-model-invocation"), true);
	assert.equal(frontmatter["disable-model-invocation"], false);
	assert.equal(typeof frontmatter.description, "string");
	assert.ok((frontmatter.description as string).trim().length > 0);
});

test("sharp-write-model-calibrate calibration-path script resolves TOML paths with exact encoding", async (t) => {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-calibrate-path-"));
	t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
	const scriptPath = fileURLToPath(new URL("../skills/sharp-write-model-calibrate/scripts/calibration-path.mjs", import.meta.url));
	const vectors: Array<[string, string]> = [
		["k3.1-pro", "k3.1-pro.toml"],
		["Foo", "%46oo.toml"],
		["foo", "foo.toml"],
		["con", "%63on.toml"],
		["vendor/Model:A", "vendor%2F%4Dodel%3A%41.toml"],
		["../outside", "..%2Foutside.toml"],
		['<>:"/\\|?*', "%3C%3E%3A%22%2F%5C%7C%3F%2A.toml"],
	];
	for (const [modelId, expectedFileName] of vectors) {
		const { stdout } = await execFileAsync(process.execPath, [
			scriptPath, "--model-id", modelId, "--agent-dir", agentDir,
		]);
		assert.equal(stdout.trim(), path.join(path.resolve(agentDir), "sharp-agents", "calibrate", expectedFileName));
	}

	const envAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-calibrate-env-"));
	t.after(() => fs.rmSync(envAgentDir, { recursive: true, force: true }));
	const { stdout: envStdout } = await execFileAsync(
		process.execPath,
		[scriptPath, "--model-id", "k3.1-pro"],
		{ env: { ...process.env, PI_CODING_AGENT_DIR: envAgentDir } },
	);
	assert.equal(envStdout.trim(), path.join(path.resolve(envAgentDir), "sharp-agents", "calibrate", "k3.1-pro.toml"));

	await assert.rejects(
		execFileAsync(process.execPath, [scriptPath, "--agent-dir", agentDir]),
		(error: unknown) => {
			const code = (error as { code?: number | string }).code;
			return typeof code === "number" && code !== 0;
		},
	);
});

test("sharp-write-model-calibrate SKILL.md documents TOML three-key contract and reload-free updates", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-write-model-calibrate/SKILL.md", import.meta.url), "utf8");
	const { frontmatter } = parseFrontmatter(skill);
	assert.equal(frontmatter.name, "sharp-write-model-calibrate");
	assert.equal(frontmatter["disable-model-invocation"], false);
	assert.equal(typeof frontmatter.description, "string");
	assert.ok((frontmatter.description as string).includes("pi-sharp-agents"));

	for (const key of ["`common`", "`main`", "`subagent`"]) {
		assert.ok(skill.includes(key), `Missing key ${key}`);
	}
	assert.ok(skill.includes("sharp-agents/calibrate"));
	assert.ok(skill.includes("无需 `/reload`"));
	assert.match(skill, /`\/reload`[^\n]*会取消所有排队和运行中的任务/);
	assert.match(skill, /先等待所有排队和运行中的任务结束/);
	assert.doesNotMatch(skill, /征得[^。\n]*确认/);
	assert.ok(skill.includes("k3.1-pro.toml"));
	assert.ok(skill.includes("%46oo.toml"));
	assert.ok(!/写入\s*<agentDir>\/model-calibrate/.test(skill));
});
