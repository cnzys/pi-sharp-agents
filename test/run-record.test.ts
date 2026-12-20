import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateUsage, createFailureRun, formatRunForModel } from "../src/run-record.ts";
import type { Usage } from "@earendil-works/pi-ai";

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
