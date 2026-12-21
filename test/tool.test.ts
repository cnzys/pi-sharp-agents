import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { validateToolArguments, type Api, type Model } from "@earendil-works/pi-ai";
import type { AgentRun, AgentToolInput, ConfigSnapshot, ExecutionRequest, ModelPoolEntry } from "../src/types.ts";
import { SUBAGENT_ENV } from "../src/constants.ts";
import { AgentParams, createAgentTool, type AgentToolRuntime } from "../src/tool.ts";
import { createRun } from "../src/run-record.ts";
import { RecordStore } from "../src/record-store.ts";
import { SessionStore } from "../src/session-store.ts";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

test("Agent tool rejects create and resume delegation from a subagent process", async () => {
	const previous = process.env[SUBAGENT_ENV];
	process.env[SUBAGENT_ENV] = "1";
	try {
		const tool = createAgentTool({} as AgentToolRuntime);
		const created = await tool.execute(
			"nested-call",
			{
				subagent_arr: [
					{
						label: "nested",
						agent_type: "coder",
						prompt: "Try to delegate again",
						model: "provider/model",
						thinking: "low",
					},
				],
			},
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(created.isError, true);
		assert.equal(created.details.results[0]?.error?.kind, "nested_delegation");
		assert.match(created.details.results[0]?.error?.message ?? "", /cannot delegate/);

		const resumed = await tool.execute(
			"nested-resume-call",
			{ resume: "agent-existing", prompt: "Try to delegate again", label: "Nested resume" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(resumed.isError, true);
		assert.equal(resumed.details.results[0]?.error?.kind, "nested_delegation");
		assert.equal(resumed.details.results[0]?.label, "Nested resume");
	} finally {
		if (previous === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previous;
	}
});

test("Agent schema leaves the trimmed resume label length bound to runtime validation", () => {
	const label = AgentParams.properties.label as unknown as {
		minLength?: number;
		maxLength?: number;
		description?: string;
	};
	assert.ok(label);
	assert.equal(label.minLength, 1);
	assert.equal(label.maxLength, undefined);
	assert.match(label.description ?? "", /Required for resume/);
	assert.match(label.description ?? "", /trimmed length must be 1-80 characters/);
});

test("new-task label schema retains its existing raw 80-character bound", () => {
	const tool = createAgentTool({} as AgentToolRuntime);
	const task = { agent_type: "coder", prompt: "test", model: "provider/model", thinking: "low" };
	const call = (label: string) => ({
		type: "toolCall" as const,
		id: "new-task-schema",
		name: "Agent",
		arguments: { subagent_arr: [{ ...task, label }] },
	});
	assert.doesNotThrow(() => validateToolArguments(tool, call("x".repeat(80))));
	assert.throws(() => validateToolArguments(tool, call(`  ${"x".repeat(80)}  `)), /80/);
});

test("Agent tool does not execute the manager after a configuration error", async () => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		let managerCalls = 0;
		const runtime = {
			getConfig: () => config,
			getConfigError: () => "model_pool contains an invalid top-level field",
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
			manager: { runBatch: () => { managerCalls += 1; throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: process.cwd(),
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const result = await tool.execute(
			"configuration-error",
			{ subagent_arr: [{ label: "Check configuration", agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "low" }] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result.isError, true);
		assert.equal(result.details.results[0]?.error?.kind, "configuration_error");
		assert.equal(result.details.results[0]?.error?.message, "model_pool contains an invalid top-level field");
		assert.equal(managerCalls, 0);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent tool uses the current resume label and preserves visible metadata after a configuration error", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-resume-config-error-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const record = records.sessions.createRecord({
			id: "agent-visible",
			parentSessionId: "parent",
			label: "检查认证模块",
			definition: {
				name: "marker", description: "marker", systemPrompt: "marker", source: "user", filePath: "marker.md", ignoredDirectives: [],
			},
			model: "sharp-test/model-a",
			thinking: "high",
			cwd: root,
			projectTrusted: false,
		});
		record.runCount = 2;
		records.register(record, { appendEntry: () => {} } as unknown as ExtensionAPI);
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			getConfig: () => config,
			getConfigError: () => "model_pool contains an invalid top-level field",
			getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
			manager: { runBatch: () => { managerCalls += 1; throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const tool = createAgentTool(runtime);
		const result = await tool.execute(
			"resume-configuration-error",
			{ resume: record.id, prompt: "继续修复认证问题", label: "继续修复认证问题" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		const run = result.details.results[0];
		assert.equal(run?.error?.kind, "configuration_error");
		assert.equal(run?.label, "继续修复认证问题");
		assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /^### 继续修复认证问题 · failed$/m);
		assert.equal(run?.agentType, "marker");
		assert.equal(run?.requestedModel, "sharp-test/model-a");
		assert.equal(run?.requestedThinking, "high");
		assert.equal(run?.runIndex, 3);
		assert.equal(run?.prompt, "继续修复认证问题");
		assert.equal(record.label, "检查认证模块");
		assert.equal(record.runCount, 2);
		assert.equal(record.runs.length, 0);

		const unknown = await tool.execute(
			"unknown-resume-configuration-error",
			{ resume: "agent-missing", prompt: "new instructions", label: "Investigate missing agent" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		const unknownRun = unknown.details.results[0];
		assert.equal(unknownRun?.error?.kind, "configuration_error");
		assert.equal(unknownRun?.label, "Investigate missing agent");
		assert.equal(unknownRun?.agentType, "unknown");
		assert.equal(unknownRun?.requestedModel, "unknown");
		assert.equal(unknownRun?.requestedThinking, "off");
		assert.equal(unknownRun?.runIndex, 0);
		assert.equal(managerCalls, 0);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent tool uses the current extension whitelist for create and resume without freezing it on records", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-tool-extensions-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		let config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: ["npm:create-approved"],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const requests: ExecutionRequest[] = [];
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			manager: {
				isAgentBusy: () => false,
				runBatch: async (batch: ExecutionRequest[]) => {
					requests.push(...batch);
					for (const request of batch) {
						request.run.status = "completed";
						request.record.runCount += 1;
						request.record.runs.push(request.run);
						if (request.run.kind === "create") {
							request.record.sessionFile = path.join(root, `${request.record.id}.jsonl`);
							fs.writeFileSync(request.record.sessionFile, "{}\\n");
						}
						records.save(request.record);
					}
					return batch.map((request) => request.run);
				},
			},
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({
				"runtime-model-low": {
					model: "p/runtime-model", thinking: "low", difficulty: "L0", label: "runtime-model-low",
					signatureCapabilities: [], modalities: ["text"],
				} satisfies ModelPoolEntry,
			}),
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: root,
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const created = await tool.execute(
			"create-with-whitelist",
			{ subagent_arr: [{ label: "Create", agent_type: "coder", prompt: "create", model: "p/runtime-model", thinking: "low" }] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(created.details.results[0]?.status, "completed");
		const agentId = created.details.results[0]!.agentId;
		assert.deepEqual(requests[0]?.extensions, ["npm:create-approved"]);
		assert.equal("extensions" in records.get(agentId)!, false);
		assert.equal("subagentExtensions" in records.get(agentId)!, false);

		config = { ...config, subagentExtensions: ["npm:resume-approved"] };
		const resumed = await tool.execute(
			"resume-with-current-whitelist",
			{ resume: agentId, prompt: "resume", label: "Resume with current whitelist" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(resumed.details.results[0]?.status, "completed");
		assert.equal(resumed.details.results[0]?.label, "Resume with current whitelist");
		assert.equal(records.get(agentId)?.label, "Create");
		assert.deepEqual(requests[1]?.extensions, ["npm:resume-approved"]);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent tool rejects an unconfigured main combination when model_pool is nonempty", async () => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const runtime = {
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({ "other-model-low": {
				model: "p/other-model", thinking: "low", difficulty: "L0", label: "other-model-low",
				signatureCapabilities: [], modalities: ["text"],
			} satisfies ModelPoolEntry }),
			manager: { runBatch: () => { throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: process.cwd(),
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const params = {
			subagent_arr: [{ label: "Inspect runtime model", agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "medium" }],
		} as AgentToolInput;
		const result = await tool.execute("unconfigured", params, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.equal(result.details.results[0]?.error?.kind, "model_unavailable", JSON.stringify(result.details.results[0]?.error));
		assert.match(result.details.results[0]?.error?.message ?? "", /not an available configured combination/);
		const unconfiguredThinking = await tool.execute("unconfigured-thinking", {
			subagent_arr: [{ label: "Inspect high thinking", agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "high" }],
		}, undefined, undefined, ctx);
		assert.equal(unconfiguredThinking.details.results[0]?.error?.kind, "model_unavailable");
		assert.match(unconfiguredThinking.details.results[0]?.error?.message ?? "", /p\/runtime-model \+ high/);
		const unconfiguredMain = await tool.execute("unconfigured-main", {
			subagent_arr: [{ label: "Inspect main combination", agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "low" }],
		}, undefined, undefined, ctx);
		assert.equal(unconfiguredMain.details.results[0]?.error?.kind, "model_unavailable");
		assert.match(unconfiguredMain.details.results[0]?.error?.message ?? "", /p\/runtime-model \+ low/);
		const duplicateTaskTitle = await tool.execute("duplicate-task-title", {
			subagent_arr: [
				{ label: "Inspect runtime model", agent_type: "coder", prompt: "first", model: "p/runtime-model", thinking: "low" },
				{ label: "Inspect runtime model", agent_type: "coder", prompt: "second", model: "p/runtime-model", thinking: "low" },
			],
		}, undefined, undefined, ctx);
		assert.equal(duplicateTaskTitle.details.results[0]?.error?.kind, "invalid_request");
		assert.match(duplicateTaskTitle.details.results[0]?.error?.message ?? "", /Duplicate task label: Inspect runtime model/);
		assert.match(duplicateTaskTitle.details.results[0]?.error?.message ?? "", /distinct title/);
		assert.doesNotMatch(duplicateTaskTitle.details.results[0]?.error?.message ?? "", /configuration label|same combination|split them|suffix/i);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent tool requires a non-empty task title for every new task", async () => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	try {
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		let managerCalls = 0;
		const runtime = {
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
			manager: { runBatch: () => { managerCalls += 1; throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const tool = createAgentTool(runtime);
		for (const label of [undefined, "", "   "]) {
			const params = {
				subagent_arr: [{ label, agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "low" }],
			} as unknown as AgentToolInput;
			const result = await tool.execute("missing-task-title", params, undefined, undefined, {} as ExtensionToolContext);
			assert.equal(result.details.results[0]?.error?.kind, "invalid_request");
			assert.match(result.details.results[0]?.error?.message ?? "", /Task label is required/);
		}
		assert.equal(managerCalls, 0);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent tool accepts distinct task titles that share one model and thinking level", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-tool-titles-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 2, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			manager: {
				runBatch: async (requests: Array<{ run: AgentRun }>) => {
					managerCalls += 1;
					return requests.map(({ run }) => {
						run.status = "completed";
						run.metrics.executionMs = 1000;
						return run;
					});
				},
			},
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({
				"runtime-model-low": {
					model: "p/runtime-model", thinking: "low", difficulty: "L0", label: "runtime-model-low",
					signatureCapabilities: [], modalities: ["text"],
				} satisfies ModelPoolEntry,
			}),
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: root,
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const result = await tool.execute(
			"shared-model-titles",
			{
				subagent_arr: [
					{ label: "Inspect authentication", agent_type: "coder", prompt: "Inspect authentication", model: "p/runtime-model", thinking: "low" },
					{ label: "Inspect authorization", agent_type: "coder", prompt: "Inspect authorization", model: "p/runtime-model", thinking: "low" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		assert.equal(result.isError, false);
		assert.deepEqual(result.details.results.map((run) => run.label), ["Inspect authentication", "Inspect authorization"]);
		assert.deepEqual(records.all().map((record) => record.label).sort(), ["Inspect authentication", "Inspect authorization"]);
		assert.equal(managerCalls, 1);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("resume schema accepts a padded 80-character label and stores independent trimmed run labels", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-resume-labels-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const requests: ExecutionRequest[] = [];
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			manager: {
				isAgentBusy: () => false,
				runBatch: async (batch: ExecutionRequest[]) => {
					requests.push(...batch);
					for (const request of batch) {
						request.run.status = "completed";
						request.run.output = `completed: ${request.run.label}`;
						request.record.runCount = Math.max(request.record.runCount, request.run.runIndex);
						request.record.runs.push(request.run);
						if (request.run.kind === "create") {
							request.record.sessionFile = path.join(root, `${request.record.id}.jsonl`);
							fs.writeFileSync(request.record.sessionFile, "{}\n");
						}
						records.save(request.record);
					}
					return batch.map((request) => request.run);
				},
			},
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: root,
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const created = await tool.execute(
			"create-original",
			{ subagent_arr: [{ label: "Original task", agent_type: "coder", prompt: "create", model: "p/runtime-model", thinking: "low" }] },
			undefined,
			undefined,
			ctx,
		);
		const agentId = created.details.results[0]!.agentId;
		const paddedLabel = `  ${"x".repeat(80)}  `;
		const firstArgs = validateToolArguments(tool, {
			type: "toolCall",
			id: "resume-first-label",
			name: "Agent",
			arguments: { resume: agentId, prompt: "fix authentication", label: paddedLabel },
		}) as AgentToolInput;
		assert.equal(firstArgs.label, paddedLabel);
		const first = await tool.execute(
			"resume-first-label",
			firstArgs,
			undefined,
			undefined,
			ctx,
		);
		const second = await tool.execute(
			"resume-second-label",
			{ resume: agentId, prompt: "verify authentication", label: "Verify authentication" },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(first.details.results[0]?.label, "x".repeat(80));
		assert.equal(first.details.results[0]?.runIndex, 2);
		assert.equal(second.details.results[0]?.label, "Verify authentication");
		assert.equal(second.details.results[0]?.runIndex, 3);
		assert.match(textOf(first), new RegExp(`^### ${"x".repeat(80)} · completed$`, "m"));
		assert.match(textOf(second), /^### Verify authentication · completed$/m);
		assert.deepEqual(requests.map((request) => request.run.label), ["Original task", "x".repeat(80), "Verify authentication"]);
		assert.ok(requests.every((request) => request.record.id === agentId));
		assert.ok(requests.every((request) => request.record.agentType === "coder"));
		assert.ok(requests.every((request) => request.run.requestedModel === "p/runtime-model"));
		assert.ok(requests.every((request) => request.run.requestedThinking === "low"));
		const record = records.get(agentId)!;
		assert.equal(record.label, "Original task");
		assert.deepEqual(record.runs.map((run) => run.label), ["Original task", "x".repeat(80), "Verify authentication"]);
		const persisted = records.sessions.loadRecord(record.recordPath);
		assert.equal(persisted.label, "Original task");
		assert.deepEqual(persisted.runs.map((run) => run.label), ["Original task", "x".repeat(80), "Verify authentication"]);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("invalid resume labels are rejected before execution or persistence side effects", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-invalid-resume-labels-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const record = records.sessions.createRecord({
			id: "agent-existing",
			parentSessionId: "parent",
			label: "Original title",
			definition: {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			},
			model: "p/runtime-model",
			thinking: "low",
			cwd: root,
			projectTrusted: false,
		});
		const historical = createRun(record, "create", "original prompt");
		historical.status = "completed";
		record.runCount = 1;
		record.runs.push(historical);
		records.save(record);
		const persistedBefore = fs.readFileSync(record.recordPath, "utf8");
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
			manager: {
				isAgentBusy: () => { managerCalls += 1; return false; },
				runBatch: async () => { managerCalls += 1; throw new Error("must not execute"); },
			},
		} as unknown as AgentToolRuntime;
		const tool = createAgentTool(runtime);
		for (const label of [undefined, "", "   ", "x".repeat(81), "two\nlines", "two\rlines", "two\0lines"]) {
			const result = await tool.execute(
				"invalid-resume-label",
				{ resume: record.id, prompt: "continue", label },
				undefined,
				undefined,
				{} as ExtensionToolContext,
			);
			assert.equal(result.details.results[0]?.error?.kind, "invalid_request");
			assert.equal(result.details.results[0]?.label, "(missing task label)");
			assert.match(result.details.results[0]?.error?.message ?? "", /Resume label|resume label/);
			assert.equal(managerCalls, 0);
			assert.equal(record.runCount, 1);
			assert.deepEqual(record.runs, [historical]);
			assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
		}
		const tooLongArgs = validateToolArguments(tool, {
			type: "toolCall",
			id: "too-long-resume-label",
			name: "Agent",
			arguments: { resume: record.id, prompt: "continue", label: `  ${"y".repeat(81)}  ` },
		}) as AgentToolInput;
		const tooLong = await tool.execute(
			"too-long-resume-label",
			tooLongArgs,
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(tooLong.details.results[0]?.error?.kind, "invalid_request");
		assert.equal(tooLong.details.results[0]?.label, "(missing task label)");
		assert.match(tooLong.details.results[0]?.error?.message ?? "", /Invalid resume label/);
		assert.equal(managerCalls, 0);
		assert.equal(record.runCount, 1);
		assert.deepEqual(record.runs, [historical]);
		assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
		const missingPrompt = await tool.execute(
			"missing-resume-prompt",
			{ resume: record.id, prompt: "   ", label: "  Missing prompt title  " },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(missingPrompt.details.results[0]?.error?.kind, "invalid_request");
		assert.equal(missingPrompt.details.results[0]?.label, "Missing prompt title");
		assert.equal(managerCalls, 0);
		assert.equal(record.runCount, 1);
		assert.deepEqual(record.runs, [historical]);
		assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("unknown resume agents report the validated current-run label", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-unknown-resume-label-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot;
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
			manager: { runBatch: async () => { managerCalls += 1; throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const tool = createAgentTool(runtime);
		const result = await tool.execute(
			"unknown-resume",
			{ resume: "agent-missing", prompt: "continue", label: "  Investigate missing agent  " },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(result.details.results[0]?.error?.kind, "unknown_resume");
		assert.equal(result.details.results[0]?.label, "Investigate missing agent");
		assert.match(textOf(result), /^### Investigate missing agent · failed$/m);
		assert.equal(managerCalls, 0);
		assert.equal(records.all().length, 0);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("Agent schema accepts mixed create and resume items but rejects cross-branch fields", () => {
	const tool = createAgentTool({} as AgentToolRuntime);
	const create = {
		label: "Create a reviewer",
		agent_type: "reviewer",
		prompt: "Review the changes",
		model: "provider/model",
		thinking: "high",
	};
	const resume = { label: "Continue implementation", resume: "agent-existing", prompt: "Fix the review findings" };
	const validate = (arguments_: unknown) => validateToolArguments(tool, {
		type: "toolCall",
		id: "mixed-schema",
		name: "Agent",
		arguments: arguments_ as never,
	});
	assert.doesNotThrow(() => validate({ subagent_arr: [create, resume] }));
	assert.doesNotThrow(() => validate({ subagent_arr: [resume, create, resume] }));
	assert.doesNotThrow(() => validate({ resume: "agent-existing", prompt: "legacy resume", label: "Legacy resume" }));
	for (const invalid of [
		{ ...resume, agent_type: "coder" },
		{ ...resume, model: "provider/model" },
		{ ...resume, thinking: "low" },
		{ ...create, resume: "agent-existing" },
	]) {
		assert.throws(() => validate({ subagent_arr: [invalid] }), /additional|unexpected|unknown field|property|union|schema/i);
	}
	assert.match(tool.description, /Combine all independent create and resume work in one subagent_arr/);
	assert.match(tool.description, /resume items use only label, resume, and prompt/);
	assert.match(tool.promptSnippet ?? "", /one subagent_arr/);
});

function createHistoricalAgent(records: RecordStore, root: string, id: string, ownerParentSessionId: string) {
	const record = records.sessions.createRecord({
		id,
		parentSessionId: ownerParentSessionId,
		label: `Original ${id}`,
		definition: {
			name: "coder",
			description: "coder",
			systemPrompt: `Snapshot for ${id}`,
			source: "project",
			filePath: `${id}.md`,
			ignoredDirectives: [],
		},
		model: "p/runtime-model",
		thinking: "low",
		cwd: root,
		projectTrusted: false,
	});
	const historical = createRun(record, "create", "original prompt");
	historical.status = "completed";
	record.runCount = 1;
	record.runs.push(historical);
	record.sessionFile = path.join(record.sessionDir, "child.jsonl");
	fs.writeFileSync(record.sessionFile, "{}\n");
	records.save(record);
	return record;
}

function mixedBatchContext(root: string, confirmations: { count: number }) {
	const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
	return {
		ctx: {
			cwd: root,
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			model,
			thinkingLevel: "low",
			scopedModels: [],
			hasUI: true,
			ui: { confirm: async () => { confirmations.count += 1; return true; } },
			isProjectTrusted: () => true,
		} as unknown as ExtensionToolContext,
		config: {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 3, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: true },
			subagentExtensions: [],
			paths: {},
		} as unknown as ConfigSnapshot,
	};
}

test("mixed batches run once and preserve input indices across resume clones and item failures", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-mixed-batch-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const first = createHistoricalAgent(records, root, "agent-first", "another-parent");
		const second = createHistoricalAgent(records, root, "agent-second", "another-parent");
		const confirmations = { count: 0 };
		const { ctx, config } = mixedBatchContext(root, confirmations);
		const requests: ExecutionRequest[] = [];
		const updates: Array<{ mode: string; labels: string[] }> = [];
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			manager: {
				isAgentBusy: () => false,
				runBatch: async (batch: ExecutionRequest[]) => {
					managerCalls += 1;
					requests.push(...batch);
					for (const request of batch) {
						request.run.status = "running";
						request.onUpdate?.(request.run);
					}
					return batch.map((request) => {
						request.run.status = "completed";
						request.run.output = `completed: ${request.run.label}`;
						request.run.usage = {
							input: 10,
							output: 2,
							cacheRead: 1,
							cacheWrite: 0,
							totalTokens: 13,
							cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
						};
						return request.run;
					});
				},
			},
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "project", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
		} as unknown as AgentToolRuntime;
		const tool = createAgentTool(runtime);
		const result = await tool.execute(
			"mixed-batch",
			{
				subagent_arr: [
					{ label: "Resume first", resume: first.id, prompt: "continue first" },
					{ label: "Create middle", agent_type: "coder", prompt: "new task", model: "p/runtime-model", thinking: "low" },
					{ label: "Missing history", resume: "agent-missing", prompt: "must fail independently" },
					{ label: "Resume second", resume: second.id, prompt: "continue second" },
				],
			},
			undefined,
			(update) => updates.push({ mode: update.details.mode, labels: update.details.results.map((run) => run.label) }),
			ctx,
		);
		assert.equal(managerCalls, 1);
		assert.equal(confirmations.count, 1);
		assert.deepEqual(requests.map((request) => request.run.kind), ["resume", "create", "resume"]);
		assert.deepEqual(requests.map((request) => request.run.label), ["Resume first", "Create middle", "Resume second"]);
		assert.deepEqual(requests.map((request) => request.run.runIndex), [2, 1, 2]);
		assert.ok(requests[0]?.forkFromSessionFile);
		assert.ok(requests[2]?.forkFromSessionFile);
		assert.notEqual(requests[0]?.record.id, first.id);
		assert.notEqual(requests[2]?.record.id, second.id);

		assert.equal(result.details.mode, "mixed");
		assert.deepEqual(result.details.results.map((run) => run.label), ["Resume first", "Create middle", "Missing history", "Resume second"]);
		assert.deepEqual(result.details.results.map((run) => run.kind), ["resume", "create", "resume", "resume"]);
		assert.deepEqual(result.details.results.map((run) => run.runIndex), [2, 1, 0, 2]);
		assert.deepEqual(result.details.results.map((run) => run.status), ["completed", "completed", "failed", "completed"]);
		assert.equal(result.details.results[0]?.agentId, requests[0]?.run.agentId);
		assert.equal(result.details.results[1]?.agentId, requests[1]?.run.agentId);
		assert.equal(result.details.results[2]?.error?.kind, "unknown_resume");
		assert.equal(result.details.results[3]?.agentId, requests[2]?.run.agentId);
		assert.notEqual(result.details.results[0]?.agentId, first.id);
		assert.notEqual(result.details.results[3]?.agentId, second.id);
		assert.equal(result.usage?.input, 30);
		assert.equal(result.usage?.output, 6);
		assert.ok(Math.abs((result.usage?.cost.total ?? 0) - 0.9) < 1e-12);
		assert.ok(updates.length > 0);
		for (const update of updates) {
			assert.equal(update.mode, "mixed");
			assert.deepEqual(update.labels, ["Resume first", "Create middle", "Missing history", "Resume second"]);
		}
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});

test("batched resumes reject a duplicate agent without blocking or cloning other resumes twice", async (t) => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-duplicate-resume-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	try {
		const records = new RecordStore(new SessionStore(path.join(root, "sessions")));
		const first = createHistoricalAgent(records, root, "agent-first", "another-parent");
		const second = createHistoricalAgent(records, root, "agent-second", "another-parent");
		const confirmations = { count: 0 };
		const { ctx, config } = mixedBatchContext(root, confirmations);
		const requests: ExecutionRequest[] = [];
		let managerCalls = 0;
		const runtime = {
			pi: { appendEntry: () => {} },
			records,
			manager: {
				isAgentBusy: () => false,
				runBatch: async (batch: ExecutionRequest[]) => {
					managerCalls += 1;
					requests.push(...batch);
					return batch.map((request) => {
						request.run.status = "completed";
						return request.run;
					});
				},
			},
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
			getModelPoolEntries: () => ({}),
		} as unknown as AgentToolRuntime;
		const result = await createAgentTool(runtime).execute(
			"duplicate-resume",
			{ subagent_arr: [
				{ label: "Resume first", resume: first.id, prompt: "continue first" },
				{ label: "Resume second", resume: second.id, prompt: "continue second" },
				{ label: "Duplicate first", resume: first.id, prompt: "must not execute twice" },
			] },
			undefined,
			undefined,
			ctx,
		);
		assert.equal(managerCalls, 1);
		assert.equal(confirmations.count, 1);
		assert.equal(requests.length, 2);
		assert.equal(new Set(requests.map((request) => request.record.id)).size, 2);
		assert.equal(records.all().length, 4);
		assert.equal(result.details.mode, "resume");
		assert.deepEqual(result.details.results.map((run) => run.label), ["Resume first", "Resume second", "Duplicate first"]);
		assert.deepEqual(result.details.results.map((run) => run.status), ["completed", "completed", "failed"]);
		assert.equal(result.details.results[2]?.error?.kind, "resume_busy");
		assert.match(result.details.results[2]?.error?.message ?? "", /Duplicate resume/);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});
