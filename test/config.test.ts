import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import { runScopedAgentsCommand, saveScopedAgents } from "../src/scoped-agents.ts";
import type { AgentDefinition, AgentRegistry, ConfigSnapshot } from "../src/types.ts";

function tempDir(t: test.TestContext): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-config-"));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	return directory;
}

function write(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, "utf8");
}

function validModelPoolEntry(extra = "", entry = `model = "provider/model"
thinking = "low"
difficulty = ["L1"]
label = "model-low"`): string {
	return `[models."model-low"]\n${entry}\n${extra}`;
}

function testAgent(name: string): AgentDefinition {
	return { name, description: `${name} description`, systemPrompt: `${name} prompt`, source: "user", filePath: `/${name}.md`, ignoredDirectives: [] };
}

function registryOf(...names: string[]): AgentRegistry {
	return { agents: new Map(names.map((name) => [name, testAgent(name)])), diagnostics: [] };
}

function interactiveContext(selection: string[] | undefined, notifications: string[]): ExtensionContext {
	return {
		mode: "tui", hasUI: true,
		ui: { custom: async () => selection, notify: (message: string, type: string) => notifications.push(`${type}:${message}`) },
	} as unknown as ExtensionContext;
}

test("loadConfiguration applies defaults and preserves an omitted enabled list", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent-home");
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.snapshot.execution, { maxTasksPerCall: 8, maxConcurrency: 4, taskTimeoutSec: 900, agentScope: "user", confirmProjectAgents: true });
	assert.equal(Object.prototype.hasOwnProperty.call(loaded.snapshot, "scopedAgents"), false);
	assert.deepEqual(loaded.snapshot.subagentExtensions, []);
	assert.deepEqual(loaded.modelPoolEntries, {});
	assert.equal(loaded.snapshot.paths.userModelPool, getConfigPaths(cwd, agentDir).userModelPool);
	assert.equal(path.basename(loaded.snapshot.paths.userModelPool), "model_pool.toml");
	assert.equal(path.basename(loaded.snapshot.paths.userModelCapabilities), "model-capabilities.toml");
	assert.equal(path.basename(loaded.snapshot.paths.projectModelPool), "model_pool.toml");
});

test("general config.toml retains the v1 contract", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, 'version = 1\n[execution]\nmax_concurrency = 2\n');
	write(paths.projectConfig, 'version = 1\n[execution]\nmax_concurrency = 3\n');
	const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.snapshot?.version, 1);
	assert.equal(loaded.snapshot?.execution.maxConcurrency, 3);
});

test("subagent extension whitelist resolves local paths from the user config directory and deduplicates", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	const absoluteExtension = path.join(cwd, "absolute-extension.ts");
	write(paths.userConfig, `version = 1
[subagent]
extensions = [
  "./extensions/relative.ts",
  "extensions/relative.ts",
  "~/extensions/home.ts",
  ${JSON.stringify(absoluteExtension)},
  "npm:@scope/pi-extension",
  "git:github.com/owner/pi-extension",
  "https://github.com/owner/pi-extension",
]
`);
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.deepEqual(loaded.snapshot?.subagentExtensions, [
		path.join(path.dirname(paths.userConfig), "extensions", "relative.ts"),
		path.join(os.homedir(), "extensions", "home.ts"),
		absoluteExtension,
		"npm:@scope/pi-extension",
		"git:github.com/owner/pi-extension",
		"https://github.com/owner/pi-extension",
	]);
});

test("subagent extension whitelist rejects builtin entries because built-ins load automatically", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	write(filePath, '[subagent]\nextensions = ["builtin:mcp"]\n');
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.snapshot, undefined);
	assert.deepEqual(loaded.modelPoolEntries, {});
	assert.match(
		loaded.error ?? "",
		/Pi built-in extensions load automatically; remove builtin: entries from subagent\.extensions/,
	);
});

test("subagent extension whitelist rejects invalid tables and entries", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	const cases = [
		'subagent = "extensions"',
		'[subagent]\nextensions = "npm:example"',
		'[subagent]\nextensions = [1]',
		'[subagent]\nextensions = [""]',
		'[subagent]\nextensions = [" "]',
		'[subagent]\nextensions = [" leading"]',
		'[subagent]\nextensions = ["trailing "]',
		'[subagent]\nextensions = ["line\\nbreak"]',
		'[subagent]\nextensions = ["nul\\u0000value"]',
	];
	for (const document of cases) {
		await t.test(document.replace(/\n/g, " "), () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.match(loaded.error ?? "", /subagent(?:\.extensions)? must/);
		});
	}
});

test("subagent extension whitelist accepts file URLs, punctuation local paths and package sources", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	const configDir = path.dirname(paths.userConfig);
	const firstTarget = path.join(configDir, "dir with space", "a b.ts");
	const secondTarget = path.join(configDir, "other.ts");
	const firstHref = pathToFileURL(firstTarget).href;
	const firstLocalhostHref = firstHref.replace("file://", "file://localhost");
	const secondHref = pathToFileURL(secondTarget).href;
	const localInputs = [
		"./a:b.ts",
		"./foo:bar.ts",
		"./http//foo.ts",
		"dir/foo:bar.ts",
		"dir/a@b:c.ts",
		"./git@github.com:x.ts",
		"dir/sub/git@x:y",
		"foo/bar@baz:qux",
		"/opt/a:b.ts",
		"~/foo:bar.ts",
		"ext.ts",
		"dir/file.ts",
		"C:\\ext.ts",
		"C:/ext.ts",
	];
	const expectedLocal = [...new Set(localInputs.map((input) =>
		input.startsWith("~/") ? path.resolve(os.homedir(), input.slice(2)) : path.resolve(configDir, input),
	))];
	const entries = [
		firstLocalhostHref,
		"./dir with space/a b.ts",
		firstHref,
		...localInputs,
		"npm:foo",
		"npm:@scope/pi-extension",
		"git:github.com/owner/pi-extension",
		"https://github.com/owner/pi-extension",
		secondHref,
	];
	write(paths.userConfig, `[subagent]\nextensions = [${entries.map((entry) => JSON.stringify(entry)).join(", ")}]\n`);
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.deepEqual(loaded.snapshot?.subagentExtensions, [
		path.resolve(firstTarget),
		...expectedLocal,
		"npm:foo",
		"npm:@scope/pi-extension",
		"git:github.com/owner/pi-extension",
		"https://github.com/owner/pi-extension",
		path.resolve(secondTarget),
	]);
});

test("subagent extension whitelist allows percent-encoded percent before 2F in file URL names", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	const target = path.join(cwd, "a%2Fb.ts");
	const source = pathToFileURL(target).href;
	const expected = fileURLToPath(source);
	write(filePath, `[subagent]\nextensions = [${JSON.stringify(source)}]\n`);
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.deepEqual(loaded.snapshot?.subagentExtensions, [expected]);
	assert.equal(source.includes("%252F"), true);
	assert.equal(path.basename(expected).includes("%2F"), true);
});

test("subagent extension whitelist rejects unsupported protocols atomically", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	const rejected = [
		"http://example.com/x.ts",
		"http:example.com/x.ts",
		"https:github.com/owner/repo",
		"https:/github.com/owner/repo",
		"HTTPS://example.com/x.ts",
		"https//example.com/x.ts",
		"http//example.com/x.ts",
		"ssh://github.com/x",
		"ssh:github.com/x",
		"ssh//github.com/x",
		"github:org/repo",
		"git@github.com:org/repo.git",
		"git@github.com:org/repo",
		"NPM:foo",
		"FILE:///tmp/x.ts",
		"foo:bar.ts",
		"C:foo",
	];
	for (const source of rejected) {
		await t.test(source, () => {
			write(filePath, `[subagent]\nextensions = ["npm:ok", ${JSON.stringify(source)}]\n`);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.match(loaded.error ?? "", /unsupported source/);
		});
	}
});

test("subagent extension whitelist rejects invalid file URLs atomically", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	const rejected = [
		"file:./relative.ts",
		"file:/single-slash.ts",
		"file://localhost:99/x.ts",
		"file:///tmp/a%2Fb.ts",
		"file:///tmp/a%5Cb.ts",
		"file:///tmp/a%2fb.ts",
		"file://%zz",
	];
	for (const source of rejected) {
		await t.test(source, () => {
			write(filePath, `[subagent]\nextensions = [${JSON.stringify(source)}]\n`);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.match(loaded.error ?? "", /subagent\.extensions invalid file URL/);
		});
	}
});

test("project-level subagent configuration is rejected only when the project is trusted", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, '[subagent]\nextensions = ["npm:user-approved"]\n');
	write(paths.projectConfig, '[subagent]\nextensions = ["npm:project-expansion"]\n');
	const untrusted = loadConfiguration(cwd, { agentDir, projectTrusted: false });
	assert.equal(untrusted.error, undefined);
	assert.deepEqual(untrusted.snapshot?.subagentExtensions, ["npm:user-approved"]);
	const trusted = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(trusted.snapshot, undefined);
	assert.deepEqual(trusted.modelPoolEntries, {});
	assert.match(trusted.error ?? "", /project-level subagent is not allowed/);
});

test("model_pool rejects version and unknown top-level fields atomically", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelPool;
	const cases: Array<[string, string, RegExp]> = [
		["version 1 with an entry", `version = 1\n${validModelPoolEntry()}`, /version is an unknown top-level model_pool field/],
		["version 2 with an entry", `version = 2\n${validModelPoolEntry()}`, /version is an unknown top-level model_pool field/],
		["future version with an entry", `version = 3\n${validModelPoolEntry()}`, /version is an unknown top-level model_pool field/],
		["only version 1", "version = 1\n", /version is an unknown top-level model_pool field/],
		["only version 2", "version = 2\n", /version is an unknown top-level model_pool field/],
		["unknown top-level scalar", `title = "invalid"\n${validModelPoolEntry()}`, /title is an unknown top-level model_pool field/],
		["unknown top-level table", `[runtime]\nenabled = true\n\n${validModelPoolEntry()}`, /runtime is an unknown top-level model_pool field/],
	];
	for (const [name, document, error] of cases) {
		await t.test(name, () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.match(loaded.error ?? "", error);
		});
	}
});

test("empty model_pool files and empty models tables remain valid empty pools", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelPool;
	for (const document of ["", "[models]\n"]) {
		await t.test(document || "empty file", () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.error, undefined);
			assert.ok(loaded.snapshot);
			assert.deepEqual(loaded.modelPoolEntries, {});
		});
	}
});

test("retired configuration filenames are ignored at both scopes", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const retiredFileName = `${["model", "info"].join("_")}.toml`;
	write(path.join(agentDir, "sharp-agents", retiredFileName), validModelPoolEntry());
	write(path.join(cwd, ".pi", "sharp-agents", retiredFileName), validModelPoolEntry());
	const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(loaded.error, undefined);
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.modelPoolEntries, {});
	assert.equal(fs.existsSync(loaded.snapshot.paths.userModelPool), false);
	assert.equal(fs.existsSync(loaded.snapshot.paths.projectModelPool), false);
});

test("model-capabilities is optional and missing entries produce empty capabilities", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userModelPool, validModelPoolEntry());
	const missing = loadConfiguration(cwd, { agentDir });
	assert.equal(missing.error, undefined);
	assert.deepEqual(missing.modelPoolEntries["model-low"]?.signatureCapabilities, []);

	write(paths.userModelCapabilities, '[models."other-provider/model"]\nsignature_capabilities = ["图片识别"]\n');
	const unmatched = loadConfiguration(cwd, { agentDir });
	assert.equal(unmatched.error, undefined);
	assert.deepEqual(unmatched.modelPoolEntries["model-low"]?.signatureCapabilities, []);
});

test("model-capabilities derives by exact full model ID and is shared by thinking levels and project entries", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userModelCapabilities, `[models."provider/model"]
signature_capabilities = ["图片识别", "代码审查"]
[models."provider/model-extra"]
signature_capabilities = ["错误前缀匹配"]
[models."Provider/model"]
signature_capabilities = ["错误大小写匹配"]
[models."provider/org/model"]
signature_capabilities = []
`);
	write(paths.userModelPool, `[models."model-low"]
model = "provider/model"
thinking = "low"
difficulty = ["L1"]
label = "model-low"
[models."model-high"]
model = "provider/model"
thinking = "high"
difficulty = ["L2"]
label = "model-high"
[models."org/model-low"]
model = "provider/org/model"
thinking = "low"
difficulty = ["L0"]
label = "org/model-low"
`);
	write(paths.projectModelPool, `[models."model-medium"]
model = "provider/model"
thinking = "medium"
difficulty = ["L3"]
label = "model-medium"
[models."project-only-low"]
model = "provider/project-only"
thinking = "low"
difficulty = ["L1"]
label = "project-only-low"
`);
	const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(loaded.error, undefined);
	assert.deepEqual(loaded.modelPoolEntries["model-low"]?.signatureCapabilities, ["图片识别", "代码审查"]);
	assert.deepEqual(loaded.modelPoolEntries["model-high"]?.signatureCapabilities, ["图片识别", "代码审查"]);
	assert.deepEqual(loaded.modelPoolEntries["model-medium"]?.signatureCapabilities, ["图片识别", "代码审查"]);
	assert.deepEqual(loaded.modelPoolEntries["org/model-low"]?.signatureCapabilities, []);
	assert.deepEqual(loaded.modelPoolEntries["project-only-low"]?.signatureCapabilities, []);
});

test("model_pool accepts multiple thinking levels for one model and defaults optional arrays", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, `version = 1
[execution]
max_tasks_per_call = 2
max_concurrency = 3
task_timeout_sec = 42
agent_scope = "both"
confirm_project_agents = false
[scoped_agents]
enabled = [" coder ", "coder", "explore"]
`);
	write(paths.userModelPool, `[models."model-low"]
model = "provider/model"
thinking = "low"
difficulty = ["L0"]
label = "model-low"
[models."model-high"]
model = "provider/model"
thinking = "high"
difficulty = ["L2"]
label = "model-high"
modalities = ["text", "image"]
`);
	write(paths.userModelCapabilities, '[models."provider/model"]\nsignature_capabilities = ["图片识别"]\n');
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.snapshot.scopedAgents, ["coder", "explore"]);
	assert.deepEqual(loaded.modelPoolEntries["model-low"], {
		model: "provider/model", thinking: "low", difficulty: ["L0"], label: "model-low", signatureCapabilities: ["图片识别"], modalities: ["text"],
	});
	assert.deepEqual(loaded.modelPoolEntries["model-high"]?.signatureCapabilities, ["图片识别"]);
	assert.deepEqual(loaded.modelPoolEntries["model-high"]?.modalities, ["text", "image"]);
});

test("legacy model_pool signature_capabilities is validated but ignored", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userModelPool, validModelPoolEntry('signature_capabilities = ["旧字段不得覆盖"]'));
	const withoutCapabilityFile = loadConfiguration(cwd, { agentDir });
	assert.equal(withoutCapabilityFile.error, undefined);
	assert.deepEqual(withoutCapabilityFile.modelPoolEntries["model-low"]?.signatureCapabilities, []);

	write(paths.userModelCapabilities, '[models."provider/model"]\nsignature_capabilities = ["能力文件"]\n');
	const withCapabilityFile = loadConfiguration(cwd, { agentDir });
	assert.equal(withCapabilityFile.error, undefined);
	assert.deepEqual(withCapabilityFile.modelPoolEntries["model-low"]?.signatureCapabilities, ["能力文件"]);
});

test("model-capabilities rejects invalid TOML, fields, keys and strings atomically", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, "[execution]\nmax_concurrency = 2\n");
	write(paths.userModelPool, validModelPoolEntry());
	const filePath = paths.userModelCapabilities;
	const entry = '[models."provider/model"]\nsignature_capabilities = ["图片识别"]\n';
	const cases: Array<[string, string, RegExp]> = [
		["invalid TOML", '[models."provider/model"\nsignature_capabilities = []\n', new RegExp(`Cannot parse ${filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)],
		["unknown top-level field", `title = "invalid"\n${entry}`, /title is an unknown top-level model_capabilities field/],
		["models is not a table", 'models = "invalid"', /models must be a table/],
		["entry is not a table", '[models]\n"provider/model" = "invalid"\n', /models\."provider\/model" must be a table/],
		["incomplete key", '[models."model"]\nsignature_capabilities = []\n', /models\."model" key must be an exact provider\/modelId/],
		["empty provider key", '[models."/model"]\nsignature_capabilities = []\n', /key must be an exact provider\/modelId/],
		["empty modelId key", '[models."provider/"]\nsignature_capabilities = []\n', /key must be an exact provider\/modelId/],
		["unknown entry field", `${entry}notes = "invalid"\n`, /models\."provider\/model"\.notes is an unknown model_capabilities field/],
		["missing signature_capabilities", '[models."provider/model"]\n', /models\."provider\/model"\.signature_capabilities is required/],
		["scalar capabilities", '[models."provider/model"]\nsignature_capabilities = "图片识别"\n', /signature_capabilities must be a string array/],
		["non-string capability", '[models."provider/model"]\nsignature_capabilities = [1]\n', /signature_capabilities must be a string array/],
		["empty capability", '[models."provider/model"]\nsignature_capabilities = [""]\n', /signature_capabilities must be a string array/],
		["whitespace capability", '[models."provider/model"]\nsignature_capabilities = [" "]\n', /signature_capabilities must be a string array/],
		["leading whitespace", '[models."provider/model"]\nsignature_capabilities = [" 图片识别"]\n', /signature_capabilities must be a string array/],
		["trailing whitespace", '[models."provider/model"]\nsignature_capabilities = ["图片识别 "]\n', /signature_capabilities must be a string array/],
		["newline capability", '[models."provider/model"]\nsignature_capabilities = ["图片\\n识别"]\n', /signature_capabilities must be a string array/],
		["NUL capability", '[models."provider/model"]\nsignature_capabilities = ["图片\\u0000识别"]\n', /signature_capabilities must be a string array/],
	];
	for (const [name, document, error] of cases) {
		await t.test(name, () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.ok(loaded.error?.includes(filePath), loaded.error);
			assert.match(loaded.error ?? "", error);
		});
	}
});

test("model_pool difficulty requires a non-empty array of unique exact task difficulties", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelPool;
	const valid = validModelPoolEntry();
	const fieldPath = `${filePath}: models."model-low".difficulty`;

	await t.test("single-element array is preserved", () => {
		write(filePath, valid);
		const loaded = loadConfiguration(cwd, { agentDir });
		assert.equal(loaded.error, undefined);
		assert.deepEqual(loaded.modelPoolEntries["model-low"]?.difficulty, ["L1"]);
	});

	await t.test("multi-element array preserves configured order", () => {
		write(filePath, valid.replace('difficulty = ["L1"]', 'difficulty = ["L3", "L0", "L2"]'));
		const loaded = loadConfiguration(cwd, { agentDir });
		assert.equal(loaded.error, undefined);
		assert.deepEqual(loaded.modelPoolEntries["model-low"]?.difficulty, ["L3", "L0", "L2"]);
	});

	const invalidCases: Array<[string, string, RegExp]> = [
		["legacy scalar string", valid.replace('difficulty = ["L1"]', 'difficulty = "L1"'), /required and must be a non-empty array/],
		["missing difficulty", valid.replace('difficulty = ["L1"]\n', ""), /required and must be a non-empty array/],
		["empty array", valid.replace('difficulty = ["L1"]', 'difficulty = []'), /required and must be a non-empty array/],
		["duplicate difficulty", valid.replace('difficulty = ["L1"]', 'difficulty = ["L1", "L1"]'), /must not contain duplicate/],
		["illegal difficulty", valid.replace('difficulty = ["L1"]', 'difficulty = ["L4"]'), /must contain only exact task difficulties/],
		["lowercase difficulty", valid.replace('difficulty = ["L1"]', 'difficulty = ["l1"]'), /must contain only exact task difficulties/],
		["leading whitespace", valid.replace('difficulty = ["L1"]', 'difficulty = [" L1"]'), /must contain only exact task difficulties/],
		["trailing whitespace", valid.replace('difficulty = ["L1"]', 'difficulty = ["L1 "]'), /must contain only exact task difficulties/],
		["newline", valid.replace('difficulty = ["L1"]', 'difficulty = ["L1\\nL2"]'), /must contain only exact task difficulties/],
		["NUL", valid.replace('difficulty = ["L1"]', 'difficulty = ["L1\\u0000"]'), /must contain only exact task difficulties/],
		["non-string item", valid.replace('difficulty = ["L1"]', 'difficulty = ["L1", 2]'), /must contain only strings/],
	];
	for (const [name, document, error] of invalidCases) {
		await t.test(name, () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.ok(loaded.error?.includes(fieldPath), loaded.error);
			assert.match(loaded.error ?? "", error);
		});
	}
});

test("modelId hyphens dots and slashes are preserved when deriving labels", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	write(getConfigPaths(cwd, agentDir).userModelPool, validModelPoolEntry("", `model = "provider/org/my-model.latest"
thinking = "high"
difficulty = ["L2"]
label = "org/my-model.latest-high"`).replace('models."model-low"', 'models."org/my-model.latest-high"'));
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.modelPoolEntries["org/my-model.latest-high"]?.model, "provider/org/my-model.latest");
});

test("different providers with the same modelId and thinking produce a real label conflict", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	const entry = (provider: string) => `[models."shared-low"]
model = "${provider}/shared"
thinking = "low"
difficulty = ["L1"]
label = "shared-low"
`;
	write(paths.userModelPool, entry("provider-a"));
	write(paths.projectModelPool, entry("provider-b"));
	const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(loaded.snapshot, undefined);
	assert.deepEqual(loaded.modelPoolEntries, {});
	assert.match(loaded.error ?? "", /label "shared-low" conflicts with user-level/);
});

test("invalid model_pool entries fail atomically with explicit field errors", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelPool;
	const cases: Array<[string, string, RegExp]> = [
		["illegal difficulty", validModelPoolEntry().replace('difficulty = ["L1"]', 'difficulty = ["L4"]'), /difficulty must/],
		["illegal thinking", validModelPoolEntry().replace('thinking = "low"', 'thinking = "maximum"'), /thinking must/],
		["missing model", validModelPoolEntry().replace('model = "provider/model"\n', ""), /model is required/],
		["bare model", validModelPoolEntry().replace('model = "provider/model"', 'model = "bare"'), /exact provider\/modelId/],
		["key mismatch", validModelPoolEntry().replace('models."model-low"', 'models."other"'), /table key, label and derived/],
		["label mismatch", validModelPoolEntry().replace('label = "model-low"', 'label = "other"'), /table key, label and derived/],
		["invalid modalities", validModelPoolEntry("modalities = \"text\""), /modalities must be a string array/],
		["invalid signatures", validModelPoolEntry('signature_capabilities = [""]'), /signature_capabilities/],
		["billing_type", validModelPoolEntry('billing_type = "api"'), /billing_type is an unknown model_pool field/],
		["size", validModelPoolEntry('size = "small"'), /size is an unknown model_pool field/],
		["strengths", validModelPoolEntry('strengths = []'), /strengths is an unknown model_pool field/],
		["excluded_tasks", validModelPoolEntry('excluded_tasks = []'), /excluded_tasks is an unknown model_pool field/],
		["notes", validModelPoolEntry('notes = ""'), /notes is an unknown model_pool field/],
		["thinking_levels", validModelPoolEntry('thinking_levels = ["low"]'), /thinking_levels is an unknown model_pool field/],
		["misspelled signatures", validModelPoolEntry('signature_capabilites = ["图片识别"]'), /signature_capabilites is an unknown model_pool field/],
		["misspelled modalities", validModelPoolEntry('modalites = ["image"]'), /modalites is an unknown model_pool field/],
		["other unknown field", validModelPoolEntry('cost = "low"'), /cost is an unknown model_pool field/],
	];
	for (const [name, document, error] of cases) {
		await t.test(name, () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.match(loaded.error ?? "", error);
		});
	}
});

test("trusted project entries override exact labels and untrusted files are ignored", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, "[execution]\nmax_concurrency = 2\n");
	write(paths.projectConfig, "[execution]\nmax_concurrency = 6\n");
	write(paths.userModelPool, validModelPoolEntry().replace('difficulty = ["L1"]', 'difficulty = ["L1", "L2"]'));
	write(paths.projectModelPool, validModelPoolEntry().replace('difficulty = ["L1"]', 'difficulty = ["L3"]'));
	const untrusted = loadConfiguration(cwd, { agentDir, projectTrusted: false });
	assert.equal(untrusted.snapshot?.execution.maxConcurrency, 2);
	assert.deepEqual(untrusted.modelPoolEntries["model-low"]?.difficulty, ["L1", "L2"]);
	const trusted = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(trusted.snapshot?.execution.maxConcurrency, 6);
	assert.deepEqual(trusted.modelPoolEntries["model-low"]?.difficulty, ["L3"]);
});

test("project override rejects a different logical combination and permits exact override", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userModelPool, validModelPoolEntry());
	await t.test("same label different combination", () => {
		write(paths.projectModelPool, validModelPoolEntry("", `model = "other-provider/model"
thinking = "low"
difficulty = ["L1"]
label = "model-low"`));
		const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
		assert.equal(loaded.snapshot, undefined);
		assert.deepEqual(loaded.modelPoolEntries, {});
		assert.match(loaded.error ?? "", /label "model-low" conflicts/);
	});
	await t.test("exact combination override is not a duplicate", () => {
		write(paths.userModelPool, validModelPoolEntry());
		write(paths.projectModelPool, validModelPoolEntry().replace('difficulty = ["L1"]', 'difficulty = ["L2"]'));
		const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
		assert.equal(loaded.error, undefined);
		assert.equal(Object.keys(loaded.modelPoolEntries).length, 1);
		assert.deepEqual(loaded.modelPoolEntries["model-low"]?.difficulty, ["L2"]);
	});
});

test("project scoped_agents is rejected without exposing a partial snapshot", (t) => {
	const cwd = tempDir(t);
	const paths = getConfigPaths(cwd, path.join(cwd, "agent"));
	write(paths.userConfig, "[execution]\nmax_concurrency = 2\n");
	write(paths.userModelPool, validModelPoolEntry());
	write(paths.projectConfig, "[scoped_agents]\nenabled = []\n");
	const loaded = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent"), projectTrusted: true });
	assert.equal(loaded.snapshot, undefined);
	assert.deepEqual(loaded.modelPoolEntries, {});
	assert.match(loaded.error ?? "", /project-level scoped_agents is not allowed/);
});

test("execution constraints reject invalid values", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userConfig;
	for (const document of [
		"version = 2", "version = 3", "[execution]\nmax_tasks_per_call = 0", "[execution]\nmax_tasks_per_call = 9",
		"[execution]\nmax_tasks_per_call = 1.5", "[execution]\nmax_concurrency = 0", "[execution]\nmax_concurrency = 9",
		"[execution]\ntask_timeout_sec = 0", "[execution]\ntask_timeout_sec = 86401", "[execution]\nagent_scope = \"all\"",
		"[execution]\nconfirm_project_agents = \"yes\"", "[scoped_agents]\nenabled = \"coder\"", "[scoped_agents]\nenabled = [\" \"]",
		"[scoped_agents]\nenabled = [\"coder\", 1]",
	]) {
		await t.test(document.replace(/\n/g, " "), () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelPoolEntries, {});
			assert.equal(typeof loaded.error, "string");
		});
	}
});

test("saveScopedAgents preserves other TOML fields and omitted versus empty states", (t) => {
	const cwd = tempDir(t);
	const filePath = path.join(cwd, "sharp-agents", "config.toml");
	write(filePath, `title = "keep me"
[execution]
max_concurrency = 7
[scoped_agents]
enabled = ["old"]
retain = "yes"
[subagent]
extensions = ["npm:keep-me"]
`);
	saveScopedAgents(filePath, [" coder ", "coder", "explore"]);
	let raw = parse(fs.readFileSync(filePath, "utf8")) as any;
	assert.equal(raw.title, "keep me");
	assert.equal(raw.execution.max_concurrency, 7);
	assert.equal(raw.scoped_agents.retain, "yes");
	assert.deepEqual(raw.scoped_agents.enabled, ["coder", "explore"]);
	assert.deepEqual(raw.subagent.extensions, ["npm:keep-me"]);
	saveScopedAgents(filePath, undefined);
	raw = parse(fs.readFileSync(filePath, "utf8")) as any;
	assert.equal(Object.prototype.hasOwnProperty.call(raw.scoped_agents, "enabled"), false);
	saveScopedAgents(filePath, []);
	raw = parse(fs.readFileSync(filePath, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, []);
	assert.equal(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith(".tmp")), false);
});

test("scoped-agents command reads disk state, preserves unknown IDs and never mutates the snapshot", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	write(config.paths.userConfig, "[execution]\nmax_concurrency = 3\n[scoped_agents]\nenabled = [\"ghost\", \"coder\", \"explore\"]\n");
	config.scopedAgents = [];
	const snapshotBefore = JSON.stringify(config);
	const notifications: string[] = [];
	const result = await runScopedAgentsCommand(interactiveContext(["coder"], notifications), config, registryOf("coder", "explore"));
	assert.deepEqual(result, { status: "saved", enabled: ["ghost", "coder"] });
	assert.equal(JSON.stringify(config), snapshotBefore);
	assert.match(notifications.join("\n"), /\/reload/);
});

test("scoped-agents command supports all-enabled, all-disabled and cancellation", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");

	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"ghost\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["coder", "explore"], []), config, registry), {
		status: "saved",
		enabled: ["ghost", "coder", "explore"],
	});
	assert.deepEqual((parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any).scoped_agents.enabled, ["ghost", "coder", "explore"]);

	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"coder\", \"ghost\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext([], []), config, registry), { status: "saved", enabled: [] });
	assert.deepEqual((parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any).scoped_agents.enabled, []);

	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"coder\"]\n");
	const before = fs.readFileSync(config.paths.userConfig, "utf8");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(undefined, []), config, registry), { status: "cancelled" });
	assert.equal(fs.readFileSync(config.paths.userConfig, "utf8"), before);
});

test("scoped-agents command keeps unchanged explicit lists and preserves unrelated tables", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");

	write(config.paths.userConfig, "[execution]\nmax_concurrency = 5\n[subagent]\nextensions = [\"npm:keep-me\"]\n[scoped_agents]\nenabled = [\"coder\", \"explore\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["explore", "coder"], []), config, registry), {
		status: "saved",
		enabled: ["coder", "explore"],
	});
	let raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, ["coder", "explore"]);
	assert.equal(raw.execution.max_concurrency, 5);
	assert.deepEqual(raw.subagent.extensions, ["npm:keep-me"]);

	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"explore\", \"ghost-a\", \"coder\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["coder", "explore"], []), config, registry), {
		status: "saved",
		enabled: ["explore", "ghost-a", "coder"],
	});
	raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, ["explore", "ghost-a", "coder"]);

	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"ghost\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext([], []), config, registry), {
		status: "saved",
		enabled: ["ghost"],
	});
	assert.deepEqual((parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any).scoped_agents.enabled, ["ghost"]);
});

test("scoped-agents command omits enabled only on changed ghost-free full selection", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");
	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"coder\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["explore", "coder"], []), config, registry), { status: "saved" });
	const raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.equal(Object.prototype.hasOwnProperty.call(raw.scoped_agents, "enabled"), false);
});

test("scoped-agents command merges multiple ghosts in stable order on full selection", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");
	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"z-ghost\", \"coder\", \"a-ghost\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["explore", "coder"], []), config, registry), {
		status: "saved",
		enabled: ["z-ghost", "coder", "a-ghost", "explore"],
	});
	assert.deepEqual((parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any).scoped_agents.enabled, [
		"z-ghost",
		"coder",
		"a-ghost",
		"explore",
	]);
});

test("scoped-agents command active all-disabled change clears ghosts", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");
	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"coder\", \"ghost\"]\n");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext([], []), config, registry), { status: "saved", enabled: [] });
	assert.deepEqual((parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any).scoped_agents.enabled, []);
});

test("scoped-agents noninteractive fallback is read-only", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot as ConfigSnapshot;
	let customCalled = false;
	const notifications: string[] = [];
	const ctx = { mode: "print", hasUI: false, ui: { custom: () => { customCalled = true; throw new Error("must not open UI"); }, notify: (message: string) => notifications.push(message) } } as unknown as ExtensionContext;
	assert.deepEqual(await runScopedAgentsCommand(ctx, config, registryOf("coder")), { status: "unavailable" });
	assert.equal(customCalled, false);
	assert.equal(fs.existsSync(config.paths.userConfig), false);
	assert.match(notifications.join("\n"), /no changes were made/);
});
