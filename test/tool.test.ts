import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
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
