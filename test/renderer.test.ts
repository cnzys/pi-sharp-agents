import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRunMetrics, formatRunSummary, formatTokens } from "../src/renderer.ts";
import { createFailureRun } from "../src/run-record.ts";
import type { AgentRun } from "../src/types.ts";

function run(): AgentRun {
	return createFailureRun(
		{
			kind: "create",
			aid: "inspect",
			agentType: "explore",
			model: "provider/model",
			thinking: "low",
			prompt: "inspect",
		},
		"unknown_failure",
		"failed",
	);
}

test("token and missing-value formatting follows the display contract", () => {
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(1_000_000), "1.0M");
	assert.equal(formatTokens(undefined), "?");
	const value = run();
	assert.equal(formatRunMetrics(value), "— · — · — · ?/? (?%)");
});

test("wide and narrow summaries retain every core metric", () => {
	const value = run();
	value.status = "completed";
	value.startedAt = new Date(0).toISOString();
	value.metrics = {
		executionMs: 12_700,
		generationMs: 1000,
		outputTokens: 28,
		tokensPerSecond: 28,
		cachePercent: 97,
		contextTokens: 36_800,
		contextWindow: 1_000_000,
		contextPercent: 3.68,
	};
	const wide = formatRunSummary(value, 140);
	assert.match(wide, /explore · inspect · provider\/model@low/);
	assert.match(wide, /12\.7s · 28 tok\/s · 97% · 36\.8k\/1\.0M \(4%\)/);
	const narrow = formatRunSummary(value, 60);
	assert.match(narrow, /\n   provider\/model@low · 12\.7s · 28 tok\/s · 97%/);
	assert.match(narrow, /36\.8k\/1\.0M/);

	value.effectiveModel = "provider/actual-model";
	value.effectiveThinking = "high";
	assert.match(formatRunSummary(value, 140), /provider\/actual-model@high/);
});
