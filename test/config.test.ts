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

function validModelInfo(extra = ""): string {
	return `[models."provider/model"]\nbilling_type = "api"\nsize = "small"\nthinking_levels = ["off", "low"]\n${extra}`;
}

function testAgent(name: string): AgentDefinition {
	return {
		name,
		description: `${name} description`,
		systemPrompt: `${name} prompt`,
		source: "user",
		filePath: `/${name}.md`,
		ignoredDirectives: [],
	};
}

function registryOf(...names: string[]): AgentRegistry {
	return { agents: new Map(names.map((name) => [name, testAgent(name)])), diagnostics: [] };
}

function interactiveContext(selection: string[] | undefined, notifications: string[]): ExtensionContext {
	return {
		mode: "tui",
		hasUI: true,
		ui: {
			custom: async () => selection,
			notify: (message: string, type: string) => notifications.push(`${type}:${message}`),
		},
	} as unknown as ExtensionContext;
}

test("loadConfiguration applies defaults and preserves an omitted enabled list", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent-home");
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.equal(loaded.error, undefined);
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.snapshot.execution, {
		maxTasksPerCall: 8,
		maxConcurrency: 4,
		taskTimeoutSec: 900,
		agentScope: "user",
		confirmProjectAgents: true,
	});
	assert.equal(Object.prototype.hasOwnProperty.call(loaded.snapshot, "scopedAgents"), false);
	assert.deepEqual(loaded.modelInfos, {});
	assert.equal(loaded.snapshot.paths.userConfig, getConfigPaths(cwd, agentDir).userConfig);
	assert.equal(loaded.snapshot.paths.projectConfig, path.join(cwd, ".pi", "sharp-agents", "config.toml"));
	assert.equal(loaded.snapshot.paths.userModelInfo, path.join(agentDir, "sharp-agents", "model_info.toml"));
	assert.equal(loaded.snapshot.paths.projectModelInfo, path.join(cwd, ".pi", "sharp-agents", "model_info.toml"));
	assert.equal(loaded.snapshot.paths.userAgentsDir, path.join(agentDir, "agents"));
	assert.equal(loaded.snapshot.paths.projectAgentsDir, path.join(cwd, ".pi", "agents"));
	assert.equal(loaded.snapshot.paths.storageRoot, path.join(agentDir, "sharp-agents", "sessions"));
});

test("configuration normalizes scoped agents and info defaults", (t) => {
	const cwd = tempDir(t);
	const paths = getConfigPaths(cwd, path.join(cwd, "agent"));
	write(paths.userConfig, `
version = 1
[execution]
max_tasks_per_call = 2
max_concurrency = 3
task_timeout_sec = 42
agent_scope = "both"
confirm_project_agents = false
[scoped_agents]
enabled = [" coder ", "coder", "explore"]
`);
	write(paths.userModelInfo, validModelInfo());
	const loaded = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") });
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.snapshot.scopedAgents, ["coder", "explore"]);
	assert.deepEqual(loaded.snapshot.execution, {
		maxTasksPerCall: 2,
		maxConcurrency: 3,
		taskTimeoutSec: 42,
		agentScope: "both",
		confirmProjectAgents: false,
	});
	assert.deepEqual(loaded.modelInfos["provider/model"], {
		billingType: "api",
		size: "small",
		modalities: ["text"],
		strengths: [],
		excludedTasks: [],
		thinkingLevels: ["off", "low"],
		notes: "",
	});
});

test("model info accepts empty values for unknown descriptive fields", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	write(
		getConfigPaths(cwd, agentDir).userModelInfo,
		validModelInfo().replace('billing_type = "api"', 'billing_type = ""').replace('size = "small"', 'size = ""'),
	);
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.modelInfos["provider/model"], {
		billingType: "",
		size: "",
		modalities: ["text"],
		strengths: [],
		excludedTasks: [],
		thinkingLevels: ["off", "low"],
		notes: "",
	});
});

test("legacy difficulties fields are ignored", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	write(getConfigPaths(cwd, agentDir).userModelInfo, validModelInfo('difficulties = ["L1", "L4"]'));
	const loaded = loadConfiguration(cwd, { agentDir });
	assert.ok(loaded.snapshot);
	assert.deepEqual(loaded.modelInfos["provider/model"], {
		billingType: "api",
		size: "small",
		modalities: ["text"],
		strengths: [],
		excludedTasks: [],
		thinkingLevels: ["off", "low"],
		notes: "",
	});
});

test("trusted project files override exact entries and untrusted files are ignored", (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const paths = getConfigPaths(cwd, agentDir);
	write(paths.userConfig, "[execution]\nmax_concurrency = 2\nagent_scope = \"user\"\n");
	write(paths.projectConfig, "[execution]\nmax_concurrency = 6\nagent_scope = \"both\"\n");
	write(paths.userModelInfo, validModelInfo().replace('size = "small"', 'size = "medium"'));
	write(paths.projectModelInfo, validModelInfo().replace('size = "small"', 'size = "large"').replace('billing_type = "api"', 'billing_type = "plan"'));

	const untrusted = loadConfiguration(cwd, { agentDir, projectTrusted: false });
	assert.equal(untrusted.snapshot?.execution.maxConcurrency, 2);
	assert.equal(untrusted.modelInfos["provider/model"]?.size, "medium");
	const trusted = loadConfiguration(cwd, { agentDir, projectTrusted: true });
	assert.equal(trusted.snapshot?.execution.maxConcurrency, 6);
	assert.equal(trusted.snapshot?.execution.agentScope, "both");
	assert.equal(trusted.modelInfos["provider/model"]?.size, "large");
	assert.equal(trusted.modelInfos["provider/model"]?.billingType, "plan");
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
	const invalidDocuments = [
		"version = 2",
		"[execution]\nmax_tasks_per_call = 0",
		"[execution]\nmax_tasks_per_call = 9",
		"[execution]\nmax_tasks_per_call = 1.5",
		"[execution]\nmax_concurrency = 0",
		"[execution]\nmax_concurrency = 9",
		"[execution]\ntask_timeout_sec = 0",
		"[execution]\ntask_timeout_sec = 86401",
		"[execution]\nagent_scope = \"all\"",
		"[execution]\nconfirm_project_agents = \"yes\"",
		"[scoped_agents]\nenabled = \"coder\"",
		"[scoped_agents]\nenabled = [\" \"]",
		"[scoped_agents]\nenabled = [\"coder\", 1]",
	];
	for (const document of invalidDocuments) {
		await t.test(document.replace(/\n/g, " "), () => {
			write(filePath, document);
			const loaded = loadConfiguration(cwd, { agentDir });
			assert.equal(loaded.snapshot, undefined);
			assert.deepEqual(loaded.modelInfos, {});
			assert.equal(typeof loaded.error, "string");
		});
	}
});

test("info constraints reject incomplete or invalid entries atomically", async (t) => {
	const cwd = tempDir(t);
	const agentDir = path.join(cwd, "agent");
	const filePath = getConfigPaths(cwd, agentDir).userModelInfo;
	const invalidDocuments = [
		"version = 2",
		'[models."provider/model"]\nsize = "small"\nthinking_levels = ["off"]',
		validModelInfo().replace('billing_type = "api"', 'billing_type = "free"'),
		validModelInfo().replace('size = "small"', 'size = "tiny"'),
		validModelInfo().replace('thinking_levels = ["off", "low"]', 'thinking_levels = ["maximum"]'),
		validModelInfo('modalities = "text"'),
		validModelInfo("notes = 1"),
		validModelInfo().replace('models."provider/model"', 'models."bare-model"'),
		validModelInfo().replace('thinking_levels = ["off", "low"]\n', ""),
	];
	for (const document of invalidDocuments) {
		await t.test(document.split("\n")[0] ?? "invalid info", () => {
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
	write(filePath, `
title = "keep me"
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
	assert.equal(raw.scoped_agents.retain, "yes");

	saveScopedAgents(filePath, []);
	raw = parse(fs.readFileSync(filePath, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, []);
	assert.equal(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith(".tmp")), false);
});

test("scoped-agents command reads disk state, preserves unknown IDs and never mutates the snapshot", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	write(config.paths.userConfig, `
[execution]
max_concurrency = 3
[scoped_agents]
enabled = ["ghost", "coder", "explore"]
`);
	config.scopedAgents = [];
	const snapshotBefore = JSON.stringify(config);
	const notifications: string[] = [];
	const result = await runScopedAgentsCommand(
		interactiveContext(["coder"], notifications),
		config,
		registryOf("coder", "explore"),
	);
	assert.deepEqual(result, { status: "saved", enabled: ["ghost", "coder"] });
	assert.equal(JSON.stringify(config), snapshotBefore);
	const raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, ["ghost", "coder"]);
	assert.equal(raw.execution.max_concurrency, 3);
	assert.match(notifications.join("\n"), /\/reload/);
});

test("scoped-agents command supports all-enabled, all-disabled and cancellation", async (t) => {
	const cwd = tempDir(t);
	const config = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot;
	assert.ok(config);
	const registry = registryOf("coder", "explore");
	write(config.paths.userConfig, "[scoped_agents]\nenabled = [\"ghost\"]\n");

	const all = await runScopedAgentsCommand(interactiveContext(["coder", "explore"], []), config, registry);
	assert.deepEqual(all, { status: "saved" });
	let raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.equal(Object.prototype.hasOwnProperty.call(raw.scoped_agents, "enabled"), false);

	const none = await runScopedAgentsCommand(interactiveContext([], []), config, registry);
	assert.deepEqual(none, { status: "saved", enabled: [] });
	raw = parse(fs.readFileSync(config.paths.userConfig, "utf8")) as any;
	assert.deepEqual(raw.scoped_agents.enabled, []);

	const before = fs.readFileSync(config.paths.userConfig, "utf8");
	const cancelled = await runScopedAgentsCommand(interactiveContext(undefined, []), config, registry);
	assert.deepEqual(cancelled, { status: "cancelled" });
	assert.equal(fs.readFileSync(config.paths.userConfig, "utf8"), before);
});

test("scoped-agents noninteractive fallback is read-only", async (t) => {
	const cwd = tempDir(t);
	const config: ConfigSnapshot = loadConfiguration(cwd, { agentDir: path.join(cwd, "agent") }).snapshot as ConfigSnapshot;
	let customCalled = false;
	const notifications: string[] = [];
	const ctx = {
		mode: "print",
		hasUI: false,
		ui: {
			custom: () => {
				customCalled = true;
				throw new Error("must not open UI");
			},
			notify: (message: string) => notifications.push(message),
		},
	} as unknown as ExtensionContext;
	const result = await runScopedAgentsCommand(ctx, config, registryOf("coder"));
	assert.deepEqual(result, { status: "unavailable" });
	assert.equal(customCalled, false);
	assert.equal(fs.existsSync(config.paths.userConfig), false);
	assert.match(notifications.join("\n"), /no changes were made/);
});
