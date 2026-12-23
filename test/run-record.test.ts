import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateUsage, createFailureRun, createRun, formatRunForModel } from "../src/run-record.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentRecord } from "../src/types.ts";

function usage(output: number, totalTokens: number): Usage {
	return {
		input: 10,
		output,
		cacheRead: 5,
		cacheWrite: 2,
		totalTokens,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
	};
}

test("usage aggregation does not substitute context snapshots for per-run consumption", () => {
	const first = createFailureRun(
		{ kind: "create", label: "a", agentType: "coder", model: "p/m", thinking: "off", prompt: "a" },
		"unknown_failure",
		"x",
	);
	const second = { ...first, runIndex: 2 };
	first.usage = usage(10, 100);
	second.usage = usage(20, 180);
	const total = aggregateUsage([first, second]);
	assert.equal(total?.output, 30);
	assert.equal(total?.totalTokens, 280);
	assert.equal(total?.cost.total, 0.66);
});

test("createRun uses the supplied run label without changing the record title", () => {
	const record = {
		id: "agent-one",
		label: "Original title",
		runCount: 1,
		agentType: "coder",
		requestedModel: "provider/model",
		requestedThinking: "low",
	} as AgentRecord;
	const run = createRun(record, "resume", "continue", "New resume title");
	assert.equal(run.label, "New resume title");
	assert.equal(run.runIndex, 2);
	assert.equal(record.label, "Original title");
	assert.match(formatRunForModel(run), /^### New resume title · queued$/m);
});

test("formatRunForModel includes output_file only when persisted output exists", () => {
	const record = {
		id: "agent-one",
		label: "plan",
		agentType: "explore",
		requestedModel: "provider/model",
		requestedThinking: "low",
		runCount: 0,
	} as AgentRecord;
	const run = createRun(record, "create", "plan");
	run.status = "completed";
	run.output = "complete plan";
	assert.doesNotMatch(formatRunForModel(run), /output_file:/);

	run.outputPath = "/tmp/agent/runs/run-1-output.md";
	assert.match(formatRunForModel(run), /output_file: \/tmp\/agent\/runs\/run-1-output\.md/);

	run.output = "x".repeat(60 * 1024);
	const truncated = formatRunForModel(run);
	assert.match(truncated, /\[Output truncated\./);
	assert.match(truncated, /output_file: \/tmp\/agent\/runs\/run-1-output\.md/);
});

test("failure formatting keeps the error before partial output", () => {
	const value = createFailureRun(
		{ kind: "create", label: "a", agentType: "coder", model: "p/m", thinking: "off", prompt: "a" },
		"provider_error",
		"provider failed",
	);
	value.output = "partial answer";
	const formatted = formatRunForModel(value);
	assert.ok(formatted.indexOf("provider_error") < formatted.indexOf("partial answer"));
	assert.match(formatted, /agent_type: coder/);
});
