import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatModelThinking, formatRunList, formatRunMetrics, formatRunSummary, formatTokens, renderAgentCall } from "../src/renderer.ts";
import { createFailureRun } from "../src/run-record.ts";
import type { AgentRun } from "../src/types.ts";

function run(): AgentRun {
	return createFailureRun(
		{
			kind: "create",
			label: "inspect",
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
	assert.equal(formatRunMetrics(value), "— · — · ?/? (?%) · —");
});

test("legacy tool results fall back to aid for display", () => {
	const legacy = { ...run(), label: undefined, aid: "legacy-label" } as unknown as AgentRun;
	const summary = formatRunSummary(legacy, 140);
	assert.match(summary, /legacy-label/);
	assert.doesNotMatch(summary, /undefined/);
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
	const metrics = "28 tok/s · 97% · 36.8k/1.0M (4%) · 12.7s";
	const wide = formatRunSummary(value, 140);
	assert.match(wide, /explore · inspect · model \(low\)/);
	assert.equal(wide.slice(-metrics.length), metrics);
	assert.equal(wide.indexOf(metrics), 140 - metrics.length);
	const narrow = formatRunSummary(value, 60);
	const narrowLine = narrow.split("\n")[1]!;
	assert.match(narrowLine, /^   model \(low\)/);
	assert.equal(narrowLine.slice(-metrics.length), metrics);
	assert.equal(narrowLine.indexOf(metrics), 60 - metrics.length);
	assert.match(narrow, /36\.8k\/1\.0M/);

	const fallback = formatRunSummary(value, 40);
	assert.match(fallback, /model \(low\) · 28 tok\/s/);

	value.effectiveModel = "provider/actual-model";
	value.effectiveThinking = "high";
	assert.match(formatRunSummary(value, 140), /actual-model \(high\)/);
});

test("run summaries omit the wrench icon", () => {
	assert.doesNotMatch(formatRunSummary(run(), 140), /🔧/);
});

test("agent call titles use the accent theme color", () => {
	const theme = {
		fg: (color: string, text: string) => `[${color}]${text}`,
		bold: (text: string) => text,
	} as unknown as Theme;
	const rendered = renderAgentCall({ resume: "agent-id" }, theme).render(80).join("\n");
	assert.equal(rendered.trimEnd(), "[accent]Agent resume agent-id");
});

test("model display removes only the provider prefix and keeps the model id", () => {
	assert.equal(formatModelThinking("stepfun-plan/step-5", "high"), "step-5 (high)");
	assert.equal(
		formatModelThinking("splash/unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", "off"),
		"unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M (off)",
	);
	assert.equal(formatModelThinking("step-5", "medium"), "step-5 (medium)");
});

test("parallel results use tree branches and preserve narrow continuations", () => {
	const first = run();
	const second = { ...run(), label: "research" };
	const third = { ...run(), label: "policy" };
	const wide = formatRunList([first, second, third], 140).split("\n");
	assert.equal(wide.length, 3);
	assert.match(wide[0]!, /^├─ /);
	assert.match(wide[1]!, /^├─ /);
	assert.match(wide[2]!, /^└─ /);

	const narrow = formatRunList([first, second], 60).split("\n");
	assert.equal(narrow.length, 4);
	assert.match(narrow[0]!, /^├─ /);
	assert.match(narrow[1]!, /^│     model \(low\)/);
	assert.match(narrow[2]!, /^└─ /);
	assert.match(narrow[3]!, /^      model \(low\)/);
});
