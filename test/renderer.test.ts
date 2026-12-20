import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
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

test("summaries stay on one left-aligned line and ellipsis-truncate overflow", () => {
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
	const expected = `Agent ✓  explore · inspect · model (low) · ${metrics}`;
	const wide = formatRunSummary(value, 200);
	assert.equal(wide, expected);
	assert.equal(formatRunSummary(value, visibleWidth(expected)), expected);

	const narrowWidth = visibleWidth(expected) - 1;
	const narrow = formatRunSummary(value, narrowWidth);
	assert.equal(narrow.split("\n").length, 1);
	assert.equal(visibleWidth(narrow), narrowWidth);
	assert.ok(stripTerminalSequences(narrow).endsWith("..."));
	assert.ok(narrow.startsWith("Agent ✓  explore · inspect · model (low)"));

	const veryNarrow = formatRunSummary(value, 40);
	assert.equal(veryNarrow.split("\n").length, 1);
	assert.equal(visibleWidth(veryNarrow), 40);
	assert.ok(stripTerminalSequences(veryNarrow).endsWith("..."));

	value.effectiveModel = "provider/actual-model";
	value.effectiveThinking = "high";
	assert.match(formatRunSummary(value, 200), /actual-model \(high\)/);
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

test("parallel results keep one tree row per subagent at narrow widths", () => {
	const first = run();
	const second = { ...run(), label: "research" };
	const third = { ...run(), label: "policy" };
	const wide = formatRunList([first, second, third], 200).split("\n");
	assert.equal(wide.length, 3);
	assert.match(wide[0]!, /^├─ /);
	assert.match(wide[1]!, /^├─ /);
	assert.match(wide[2]!, /^└─ /);

	const narrow = formatRunList([first, second], 60).split("\n");
	assert.equal(narrow.length, 2);
	assert.match(narrow[0]!, /^├─ Agent/);
	assert.match(narrow[1]!, /^└─ Agent/);
	for (const line of narrow) {
		assert.equal(visibleWidth(line), 60);
		assert.ok(stripTerminalSequences(line).endsWith("..."));
	}
});
