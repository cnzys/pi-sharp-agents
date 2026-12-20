import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

function validModelInfo(extra = "", entry = `model = "provider/model"
thinking = "low"
difficulty = "L1"
label = "model-low"`): string {
	return `version = 2\n[models."model-low"]\n${entry}\n${extra}`;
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
	assert.deepEqual(loaded.modelInfos, {});
	assert.equal(loaded.snapshot.paths.userModelInfo, getConfigPaths(cwd, agentDir).userModelInfo);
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

test("v2 accepts multiple thinking levels for one model and defaults optional arrays", (t) => {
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
	write(paths.userModelInfo, `version = 2
[models."model-low"]
model = "provider/model"
thinking = "low"
difficulty = "L0"
label = "model-low"
[models."model-high"]
model = "provider/model"
thinking = "high"
difficulty = "L2"
label = "model-high"
modalities = ["text", "image"]
signature_capabilities = ["图片识别"]
`);
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.snapshot.scopedAgents, ["coder", "explore"]);
	assert.deepEqual(loaded.modelInfos["model-low"], {
		model: "provider/model", thinking: "low", difficulty: "L0", label: "model-low", signatureCapabilities: [], modalities: ["text"],
	});
	assert.deepEqual(loaded.modelInfos["model-high"]?.signatureCapabilities, ["图片识别"]);
	assert.deepEqual(loaded.modelInfos["model-high"]?.modalities, ["text", "image"]);
});

test("modelId hyphens dots and slashes are preserved when deriving labels", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	write(getConfigPaths(cwd, agentDir).userModelInfo, validModelInfo("", `model = "provider/org/my-model.v1"
thinking = "high"
difficulty = "L2"
label = "org/my-model.v1-high"`).replace('models."model-low"', 'models."org/my-model.v1-high"'));
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.equal(loaded.modelInfos["org/my-model.v1-high"]?.model, "provider/org/my-model.v1");
});

test("different providers with the same modelId and thinking produce a real label conflict", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	const entry = (provider: string) => `version = 2
[models."shared-low"]
model = "${provider}/shared"
thinking = "low"
difficulty = "L1"
label = "shared-low"
`;
	write(paths.userModelInfo, entry("provider-a"));
	write(paths.projectModelInfo, entry("provider-b"));
	const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(loaded.snapshot, undefined);
	assert.deepEqual(loaded.modelInfos, {});
	assert.match(loaded.error ?? "", /label "shared-low" conflicts with user-level/);
});

test("invalid v2 entries fail atomically with explicit field errors", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelInfo;
	const cases: Array<[string, string, RegExp]> = [
		["legacy version", validModelInfo().replace("version = 2", "version = 1"), /version 1.*migrate to version 2/],
		["missing version", validModelInfo().replace("version = 2\n", ""), /version is required/],
		["future version", validModelInfo().replace("version = 2", "version = 3"), /version must/],
		["illegal difficulty", validModelInfo().replace('difficulty = "L1"', 'difficulty = "L4"'), /difficulty must/],
		["illegal thinking", validModelInfo().replace('thinking = "low"', 'thinking = "maximum"'), /thinking must/],
		["missing model", validModelInfo().replace('model = "provider/model"\n', ""), /model is required/],
		["bare model", validModelInfo().replace('model = "provider/model"', 'model = "bare"'), /exact provider\/modelId/],
		["key mismatch", validModelInfo().replace('models."model-low"', 'models."other"'), /table key, label and derived/],
		["label mismatch", validModelInfo().replace('label = "model-low"', 'label = "other"'), /table key, label and derived/],
		["invalid modalities", validModelInfo("modalities = \"text\""), /modalities must be a string array/],
		["invalid signatures", validModelInfo('signature_capabilities = [""]'), /signature_capabilities/],
		["v1 billing", validModelInfo('billing_type = "api"'), /billing_type was removed in v2/],
		["v1 size", validModelInfo('size = "small"'), /size was removed in v2/],
		["v1 strengths", validModelInfo('strengths = []'), /strengths was removed in v2/],
		["v1 exclusions", validModelInfo('excluded_tasks = []'), /excluded_tasks was removed in v2/],
		["v1 notes", validModelInfo('notes = ""'), /notes was removed in v2/],
		["v1 levels", validModelInfo('thinking_levels = ["low"]'), /thinking_levels was removed in v2/],
		["misspelled signatures", validModelInfo('signature_capabilites = ["图片识别"]'), /signature_capabilites is an unknown v2 field/],
		["misspelled modalities", validModelInfo('modalites = ["image"]'), /modalites is an unknown v2 field/],
		["other unknown field", validModelInfo('cost = "low"'), /cost is an unknown v2 field/],
	];
	for (const [name, document, error] of cases) {
		await t.test(name, () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelInfos, {});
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
	write(paths.userModelInfo, validModelInfo());
	write(paths.projectModelInfo, validModelInfo().replace('difficulty = "L1"', 'difficulty = "L3"'));
	const untrusted = loadConfiguration(cwd, { agentDir, projectTrusted: false });
	assert.equal(untrusted.snapshot?.execution.maxConcurrency, 2);
	assert.equal(untrusted.modelInfos["model-low"]?.difficulty, "L1");
	const trusted = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(trusted.snapshot?.execution.maxConcurrency, 6);
	assert.equal(trusted.modelInfos["model-low"]?.difficulty, "L3");
});

test("project override rejects a different logical combination and permits exact override", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userModelInfo, validModelInfo());
	await t.test("same label different combination", () => {
		write(paths.projectModelInfo, validModelInfo("", `model = "other-provider/model"
thinking = "low"
difficulty = "L1"
label = "model-low"`));
		const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
		assert.equal(loaded.snapshot, undefined);
		assert.deepEqual(loaded.modelInfos, {});
		assert.match(loaded.error ?? "", /label "model-low" conflicts/);
	});
	await t.test("exact combination override is not a duplicate", () => {
		write(paths.userModelInfo, validModelInfo());
		write(paths.projectModelInfo, validModelInfo().replace('difficulty = "L1"', 'difficulty = "L2"'));
		const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: true });
		assert.equal(loaded.error, undefined);
		assert.equal(Object.keys(loaded.modelInfos).length, 1);
		assert.equal(loaded.modelInfos["model-low"]?.difficulty, "L2");
	});
});

test("project scoped_agents is rejected without exposing a partial snapshot", (t) => {
	const cwd = tempDir(t);
	const paths = getConfigPaths(cwd, path.join(cwd, "agent"));
	write(paths.userConfig, "[execution]\nmax_concurrency = 2\n");
	write(paths.userModelInfo, validModelInfo());
	write(paths.projectConfig, "[scoped_agents]\nenabled = []\n");
	const loaded = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent"), projectTrusted: true });
	assert.equal(loaded.snapshot, undefined);
	assert.deepEqual(loaded.modelInfos, {});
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
			assert.deepEqual(loaded.modelInfos, {});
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
`);
	saveScopedAgents(filePath, [" coder ", "coder", "explore"]);
	let raw = parse(fs.readFileSync(filePath, "utf8")) as any;
	assert.equal(raw.title, "keep me");
	assert.equal(raw.execution.max_concurrency, 7);
	assert.equal(raw.scoped_agents.retain, "yes");
	assert.deepEqual(raw.scoped_agents.enabled, ["coder", "explore"]);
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
	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"ghost\"]\n");
	const registry = registryOf("coder", "explore");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(["coder", "explore"], []), config, registry), { status: "saved" });
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext([], []), config, registry), { status: "saved", enabled: [] });
	const before = fs.readFileSync(config.paths.userConfig, "utf8");
	assert.deepEqual(await runScopedAgentsCommand(interactiveContext(undefined, []), config, registry), { status: "cancelled" });
	assert.equal(fs.readFileSync(config.paths.userConfig, "utf8"), before);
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
