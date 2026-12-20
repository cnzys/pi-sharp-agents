import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentToolInput, ConfigSnapshot, ModelInfo } from "../src/types.ts";
import { SUBAGENT_ENV } from "../src/constants.ts";
import { createAgentTool, type AgentToolRuntime } from "../src/tool.ts";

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
			{ resume: "agent-existing", prompt: "Try to delegate again" },
			undefined,
			undefined,
			{} as ExtensionToolContext,
		);
		assert.equal(resumed.isError, true);
		assert.equal(resumed.details.results[0]?.error?.kind, "nested_delegation");
	} finally {
		if (previous === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previous;
	}
});

test("Agent tool rejects runtime models without a configured exact combination", async () => {
	const previousMarker = process.env[SUBAGENT_ENV];
	delete process.env[SUBAGENT_ENV];
	try {
		const model = { provider: "p", id: "runtime-model", input: ["text"], reasoning: true, contextWindow: 1000 } as Model<Api>;
		const config = {
			version: 1,
			execution: { maxTasksPerCall: 8, maxConcurrency: 1, taskTimeoutSec: 10, agentScope: "user", confirmProjectAgents: false },
			paths: {},
		} as ConfigSnapshot;
		const runtime = {
			getConfig: () => config,
			getConfigError: () => undefined,
			getRegistry: () => ({ agents: new Map([["coder", {
				name: "coder", description: "coder", systemPrompt: "coder", source: "user", filePath: "coder.md", ignoredDirectives: [],
			}]]), diagnostics: [] }),
			getModelInfos: () => ({ "runtime-model-low": {
				model: "p/runtime-model", thinking: "low", difficulty: "L0", label: "runtime-model-low",
				signatureCapabilities: [], modalities: ["text"],
			} satisfies ModelInfo }),
			manager: { runBatch: () => { throw new Error("must not execute"); } },
		} as unknown as AgentToolRuntime;
		const ctx = {
			cwd: process.cwd(),
			sessionManager: { getSessionId: () => "parent", getSessionFile: () => undefined },
			modelRegistry: { getAvailable: () => [model] },
			scopedModels: [],
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext;
		const tool = createAgentTool(runtime);
		const params = {
			subagent_arr: [{ agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "medium" }],
		} as AgentToolInput;
		const result = await tool.execute("unconfigured", params, undefined, undefined, ctx);
		assert.equal(result.isError, true);
		assert.equal(result.details.results[0]?.error?.kind, "model_unavailable", JSON.stringify(result.details.results[0]?.error));
		assert.match(result.details.results[0]?.error?.message ?? "", /not available, configured/);
		const unconfiguredThinking = await tool.execute("unconfigured-thinking", {
			subagent_arr: [{ agent_type: "coder", prompt: "test", model: "p/runtime-model", thinking: "high" }],
		}, undefined, undefined, ctx);
		assert.equal(unconfiguredThinking.details.results[0]?.error?.kind, "model_unavailable");
		assert.match(unconfiguredThinking.details.results[0]?.error?.message ?? "", /p\/runtime-model \+ high/);
		const duplicateCombination = await tool.execute("duplicate-combination", {
			subagent_arr: [
				{ label: "runtime-model-low", agent_type: "coder", prompt: "first", model: "p/runtime-model", thinking: "low" },
				{ label: "runtime-model-low", agent_type: "coder", prompt: "second", model: "p/runtime-model", thinking: "low" },
			],
		}, undefined, undefined, ctx);
		assert.equal(duplicateCombination.details.results[0]?.error?.kind, "invalid_request");
		assert.match(duplicateCombination.details.results[0]?.error?.message ?? "", /split them into separate Agent calls/);
		assert.match(duplicateCombination.details.results[0]?.error?.message ?? "", /without changing or suffixing the label/);
	} finally {
		if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
		else process.env[SUBAGENT_ENV] = previousMarker;
	}
});
