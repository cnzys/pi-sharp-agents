import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { formatDuration, formatModelThinking, formatRunList, formatRunMetrics, formatRunSummary, formatTokens, renderAgentCall, renderAgentResult } from "../src/renderer.ts";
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

test("durations use whole-second precision without rounding up", () => {
	assert.equal(formatDuration(90_500), "1m30s");
	assert.equal(formatDuration(30_999), "30s");
	assert.equal(formatDuration(59_999), "59s");
	assert.equal(formatDuration(60_000), "1m0s");
	assert.equal(formatDuration(3_661_000), "1h1m1s");
	assert.equal(formatDuration(undefined), "—");
	assert.equal(formatDuration(Number.NaN), "—");
	assert.equal(formatDuration(Number.POSITIVE_INFINITY), "—");
	assert.equal(formatDuration(-1), "—");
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
	const metrics = "28 tok/s · 97% · 36.8k/1.0M (4%) · 12s";
	const expected = `Agent ✓  explore · model (low) · inspect · ${metrics}`;
	const wide = formatRunSummary(value, 200);
	assert.equal(wide, expected);
	assert.equal(formatRunSummary(value, visibleWidth(expected)), expected);

	const narrowWidth = visibleWidth(expected) - 1;
	const narrow = formatRunSummary(value, narrowWidth);
	assert.equal(narrow.split("\n").length, 1);
	assert.equal(visibleWidth(narrow), narrowWidth);
	assert.ok(stripTerminalSequences(narrow).endsWith("..."));
	assert.ok(narrow.startsWith("Agent ✓  explore · model (low) · inspect"));

	const veryNarrow = formatRunSummary(value, 40);
	assert.equal(veryNarrow.split("\n").length, 1);
	assert.equal(visibleWidth(veryNarrow), 40);
	assert.ok(stripTerminalSequences(veryNarrow).endsWith("..."));

	value.effectiveModel = "provider/actual-model";
	value.effectiveThinking = "high";
	assert.match(formatRunSummary(value, 200), /actual-model \(high\)/);
});

test("collapsed and expanded summaries keep the task title and model thinking", () => {
	const value = run();
	value.label = "检查认证模块";
	value.kind = "resume";
	value.status = "completed";
	value.startedAt = new Date(0).toISOString();
	value.requestedModel = "kimi-coding/k3.1-pro";
	value.requestedThinking = "low";
	value.metrics.executionMs = 90_500;
	const result = {
		content: [{ type: "text" as const, text: "" }],
		details: { mode: "create" as const, results: [value], isError: false },
	};
	const theme = { fg: (_color: string, text: string) => text } as unknown as Theme;
	const context = { state: {}, invalidate: () => {} };
	for (const expanded of [false, true]) {
		const rendered = renderAgentResult(result, { expanded, isPartial: false }, theme, context, 200).render(200).join("\n");
		assert.match(rendered, /k3\.1-pro \(low\) · 检查认证模块/);
		assert.match(rendered, /检查认证模块/);
		assert.match(rendered, /1m30s/);
		assert.doesNotMatch(rendered, /k3\.1-pro-low/);
	}
});

test("every run status keeps the task title and model thinking in its summary", () => {
	const value = run();
	value.label = "检查认证模块";
	value.requestedModel = "kimi-coding/k3.1-pro";
	value.requestedThinking = "low";
	for (const status of ["queued", "running", "completed", "failed", "aborted"] as const) {
		value.status = status;
		const summary = formatRunSummary(value, 200);
		assert.match(summary, /检查认证模块/);
		assert.match(summary, /k3\.1-pro \(low\)/);
	}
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

test("run list handles empty input and non-positive widths", () => {
	assert.equal(formatRunList([]), "");
	assert.equal(formatRunList([run()], 0), "");
	assert.equal(formatRunList([run()], -1), "");
});

test("run list truncates the tree prefix at widths from one to four", () => {
	const first = run();
	const runs = [first, { ...run(), label: "research" }];
	for (const width of [1, 2, 3]) {
		const expected = "└─ ".slice(0, width);
		for (const result of [formatRunList([first], width), formatRunList(runs, width)]) {
			assert.equal(stripTerminalSequences(result), expected);
			assert.equal(visibleWidth(result), width);
		}
	}

	const single = formatRunList([first], 4);
	assert.match(single, /^└─ /);
	assert.equal(visibleWidth(single), 4);

	const multiple = formatRunList(runs, 4).split("\n");
	assert.equal(multiple.length, 2);
	assert.match(multiple[0]!, /^├─ /);
	assert.match(multiple[1]!, /^└─ /);
	for (const line of multiple) assert.equal(visibleWidth(line), 4);
});

test("single results use the final tree branch and reserve prefix width", () => {
	const line = formatRunList([run()], 60);
	assert.equal(line.split("\n").length, 1);
	assert.match(line, /^└─ Agent/);
	assert.equal(visibleWidth(line), 60);
	assert.ok(stripTerminalSequences(line).endsWith("..."));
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
