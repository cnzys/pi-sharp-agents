import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  stripTerminalSequences,
  visibleWidth,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  AGENT_RESULT_HINT,
  AGENT_SPINNER_FRAMES,
  AGENT_SPINNER_INTERVAL_MS,
  AgentResultComponent,
  formatDuration,
  formatModelThinking,
  formatRunList,
  formatRunMetrics,
  formatRunSummary,
  formatTokens,
  renderAgentCall,
  renderAgentResult,
  type AgentRendererState,
} from "../src/renderer.ts";
import { createFailureRun } from "../src/run-record.ts";
import type {
  AgentRun,
  AgentToolDetails,
  AgentToolInput,
} from "../src/types.ts";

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

const theme = {
  fg: (_color: string, text: string) => text,
  style: (text: string) => text,
} as unknown as Theme;

function toolResult(value: AgentRun): AgentToolResult<AgentToolDetails> {
  return {
    content: [{ type: "text", text: "" }],
    details: { mode: "create", results: [value], isError: false },
  };
}

function runningRun(): AgentRun {
  const value = run();
  value.status = "running";
  value.activities = [
    { toolCallId: "call-1", toolName: "read", args: {}, status: "running" },
  ];
  return value;
}

function rendererHarness(value: AgentRun, expanded: boolean) {
  const context = {
    state: {} as AgentRendererState,
    invalidations: 0,
    invalidate() {
      this.invalidations++;
    },
  };
  const result = toolResult(value);
  return {
    context,
    render(isPartial = true) {
      return renderAgentResult(
        result,
        { expanded, isPartial },
        theme,
        context,
        200,
      )
        .render(200)
        .join("\n");
    },
  };
}

test("token and missing-value formatting follows the display contract", () => {
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1500), "1.5k");
  assert.equal(formatTokens(1_000_000), "1.0M");
  assert.equal(formatTokens(undefined), "?");
  const value = run();
  assert.equal(formatRunMetrics(value), "— · — · ?/? (?%) · —");
});

test("formatRunMetrics formats tokensPerSecond directly without recalculating from generationMs", () => {
  const value = run();
  value.startedAt = new Date(0).toISOString();
  value.metrics = {
    executionMs: 142_000,
    generationMs: 999_999,
    outputTokens: 1,
    tokensPerSecond: 101.063,
  };
  assert.equal(formatRunMetrics(value), "101 tok/s · — · ?/? (?%) · 2m22s");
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
  const legacy = {
    ...run(),
    label: undefined,
    aid: "legacy-label",
  } as unknown as AgentRun;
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
  const expected = `✓ N Explore · model (low) · inspect · ${metrics}`;
  const wide = formatRunSummary(value, 200);
  assert.equal(wide, expected);
  assert.equal(formatRunSummary(value, visibleWidth(expected)), expected);

  const narrowWidth = visibleWidth(expected) - 1;
  const narrow = formatRunSummary(value, narrowWidth);
  assert.equal(narrow.split("\n").length, 1);
  assert.equal(visibleWidth(narrow), narrowWidth);
  assert.ok(stripTerminalSequences(narrow).endsWith("..."));
  assert.ok(narrow.startsWith("✓ N Explore · model (low) · inspect"));
  assert.doesNotMatch(wide, /Agent /);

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
    details: { mode: "resume" as const, results: [value], isError: false },
  };
  const theme = {
    fg: (_color: string, text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const context = { state: {}, invalidate: () => {} };
  for (const expanded of [false, true]) {
    const rendered = renderAgentResult(
      result,
      { expanded, isPartial: false },
      theme,
      context,
      200,
    )
      .render(200)
      .join("\n");
    assert.match(rendered, /✓ R Explore/);
    assert.match(rendered, /k3\.1-pro \(low\) · 检查认证模块/);
    assert.match(rendered, /检查认证模块/);
    assert.match(rendered, /1m30s/);
    assert.doesNotMatch(rendered, /k3\.1-pro-low/);
  }
});

test("summaries capitalize agent types only for display", () => {
  const value = run();
  value.status = "completed";
  for (const [agentType, title] of [
    ["explore", "Explore"],
    ["coder", "Coder"],
    ["reviewer", "Reviewer"],
  ] as const) {
    value.agentType = agentType;
    assert.match(formatRunSummary(value, 140), new RegExp(`^✓ N ${title} ·`));
    assert.equal(value.agentType, agentType);
  }
});

test("every run status keeps the task title and model thinking in its summary", () => {
  const value = run();
  value.label = "检查认证模块";
  value.requestedModel = "kimi-coding/k3.1-pro";
  value.requestedThinking = "low";
  for (const status of [
    "queued",
    "running",
    "completed",
    "failed",
    "aborted",
  ] as const) {
    value.status = status;
    const summary = formatRunSummary(value, 200);
    assert.doesNotMatch(summary, /^Agent /);
    assert.match(summary, /^[⋯⠋✓✗■] N Explore ·/);
    assert.match(summary, /检查认证模块/);
    assert.match(summary, /k3\.1-pro \(low\)/);
  }
});

test("collapsed and expanded running results advance through the same braille frames", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  for (const expanded of [false, true]) {
    const value = runningRun();
    const harness = rendererHarness(value, expanded);
    assert.match(harness.render(), /⠋ N Explore/);
    assert.doesNotMatch(harness.render(), /Agent /);
    for (const [index, frame] of AGENT_SPINNER_FRAMES.entries()) {
      const rendered = harness.render();
      assert.match(rendered, new RegExp(`${frame} N Explore`));
      assert.doesNotMatch(rendered, /Agent /);
      if (expanded) assert.match(rendered, new RegExp(`${frame} read \{\}`));
      if (index < AGENT_SPINNER_FRAMES.length - 1)
        t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
    }
    assert.equal(
      harness.context.invalidations,
      AGENT_SPINNER_FRAMES.length - 1,
    );
  }
});

test("repeated partial renders reuse the timer and preserve animation progress", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const harness = rendererHarness(runningRun(), false);
  harness.render();
  const timer = harness.context.state.timer;
  assert.ok(timer);

  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS / 2);
  for (let index = 0; index < 3; index++) harness.render();
  assert.equal(harness.context.state.timer, timer);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS / 2);
  assert.match(harness.render(), /⠙ N Explore/);
  for (let index = 0; index < 3; index++) harness.render();
  assert.equal(harness.context.state.timer, timer);
  assert.equal(harness.context.invalidations, 1);

  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  assert.match(harness.render(), /⠹ N Explore/);
  assert.equal(harness.context.invalidations, 2);
});

test("final and failed results clear the animation timer and stop invalidating", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  for (const status of ["completed", "failed", "aborted"] as const) {
    const value = runningRun();
    const harness = rendererHarness(value, false);
    harness.render();
    t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
    value.status = status;
    value.activities = [];
    assert.doesNotMatch(harness.render(false), /⠋|⠙/);
    assert.equal(harness.context.state.timer, undefined);
    assert.equal(harness.context.state.frameIndex, 0);
    const invalidations = harness.context.invalidations;
    t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS * 3);
    harness.render(false);
    assert.equal(harness.context.invalidations, invalidations);
  }
});

test("parallel runs keep animating until the last running run settles", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const first = runningRun();
  const second = { ...runningRun(), label: "research" };
  const context: {
    state: AgentRendererState;
    invalidations: number;
    invalidate(): void;
  } = {
    state: {},
    invalidations: 0,
    invalidate() {
      this.invalidations++;
    },
  };
  const result: AgentToolResult<AgentToolDetails> = {
    content: [{ type: "text", text: "" }],
    details: { mode: "create", results: [first, second], isError: false },
  };
  const render = () =>
    renderAgentResult(
      result,
      { expanded: false, isPartial: true },
      theme,
      context,
      200,
    );
  render();
  const timer = context.state.timer;
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  first.status = "completed";
  render();
  assert.equal(context.state.timer, timer);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  second.status = "failed";
  render();
  assert.equal(context.state.timer, undefined);
  assert.equal(context.invalidations, 2);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS * 3);
  assert.equal(context.invalidations, 2);
});

test("non-partial running results and missing details do not leave an animation timer", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const value = runningRun();
  const result = toolResult(value);
  const context: {
    state: AgentRendererState;
    invalidations: number;
    invalidate(): void;
  } = {
    state: {},
    invalidations: 0,
    invalidate() {
      this.invalidations++;
    },
  };
  renderAgentResult(
    result,
    { expanded: false, isPartial: true },
    theme,
    context,
    200,
  );
  assert.ok(context.state.timer);
  renderAgentResult(
    result,
    { expanded: false, isPartial: false },
    theme,
    context,
    200,
  );
  assert.equal(context.state.timer, undefined);
  renderAgentResult(
    result,
    { expanded: false, isPartial: true },
    theme,
    context,
    200,
  );
  assert.ok(context.state.timer);
  const withoutDetails: AgentToolResult<AgentToolDetails> = {
    content: [{ type: "text", text: "Agent: no result" }],
    details: undefined as unknown as AgentToolDetails,
  };
  renderAgentResult(
    withoutDetails,
    { expanded: false, isPartial: true },
    theme,
    context,
    200,
  );
  assert.equal(context.state.timer, undefined);
  const invalidations = context.invalidations;
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS * 3);
  assert.equal(context.invalidations, invalidations);
});

test("run summaries omit the wrench icon", () => {
  assert.doesNotMatch(formatRunSummary(run(), 140), /🔧/);
});

test("single-item agent call titles use the task count and accent theme color", () => {
  const theme = {
    fg: (color: string, text: string) => `[${color}]${text}`,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const rendered = renderAgentCall(
    {
      subagent_arr: [
        {
          mode: "resume",
          resume: "agent-id",
          label: "继续修复认证问题",
          prompt: "continue",
        },
      ],
    },
    theme,
  )
    .render(80)
    .join("\n");
  assert.equal(rendered.trimEnd(), "[accent]Agent 1 task");
});

test("model display removes only the provider prefix and keeps the model id", () => {
  assert.equal(
    formatModelThinking("stepfun-plan/step-5", "high"),
    "step-5 (high)",
  );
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
    for (const result of [
      formatRunList([first], width),
      formatRunList(runs, width),
    ]) {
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
  const line = formatRunList([run()], 40);
  assert.equal(line.split("\n").length, 1);
  assert.match(line, /^└─ ✗ N Explore/);
  assert.doesNotMatch(line, /Agent /);
  assert.equal(visibleWidth(line), 40);
  assert.ok(stripTerminalSequences(line).endsWith("..."));
});

test("parallel results keep one tree row per subagent at narrow widths", () => {
  const first = run();
  const second = { ...run(), label: "research" };
  const third = { ...run(), label: "policy" };
  const wide = formatRunList([first, second, third], 200).split("\n");
  assert.equal(wide.length, 3);
  assert.match(wide[0]!, /^├─ ✗ N Explore/);
  assert.match(wide[1]!, /^├─ ✗ N Explore/);
  assert.match(wide[2]!, /^└─ ✗ N Explore/);
  for (const line of wide) assert.doesNotMatch(line, /Agent /);

  const narrow = formatRunList([first, second], 40).split("\n");
  assert.equal(narrow.length, 2);
  assert.match(narrow[0]!, /^├─ ✗ N Explore/);
  assert.match(narrow[1]!, /^└─ ✗ N Explore/);
  for (const line of narrow) {
    assert.equal(visibleWidth(line), 40);
    assert.ok(stripTerminalSequences(line).endsWith("..."));
  }
});

test("mixed create and resume batches retain the task-count title and ordered result tree", () => {
  const callTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const call = renderAgentCall(
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Create review",
          agent_type: "reviewer",
          prompt: "review",
          model: "provider/model",
          thinking: "low",
        },
        {
          mode: "resume",
          label: "Resume implementation",
          resume: "agent-existing",
          prompt: "continue",
        },
      ],
    },
    callTheme,
  )
    .render(100)
    .join("\n");
  assert.equal(call.trimEnd(), "Agent 2 tasks");

  const created = {
    ...run(),
    label: "Create review",
    status: "completed" as const,
  };
  const resumed = {
    ...run(),
    kind: "resume" as const,
    label: "Resume implementation",
    agentId: "agent-cloned",
    runIndex: 2,
    status: "completed" as const,
  };
  const result: AgentToolResult<AgentToolDetails> = {
    content: [{ type: "text", text: "" }],
    details: { mode: "mixed", results: [created, resumed], isError: false },
  };
  const context = { state: {}, invalidate: () => {} };
  const collapsed = renderAgentResult(
    result,
    { expanded: false, isPartial: false },
    theme,
    context,
    200,
  )
    .render(200)
    .join("\n");
  const rows = collapsed.split("\n");
  assert.equal(rows.length, 3);
  assert.match(rows[0]!, /^├─ ✓ N Explore.*Create review/);
  assert.match(rows[1]!, /^└─ ✓ R Explore.*Resume implementation/);
  assert.equal(rows[2], AGENT_RESULT_HINT);
  const expanded = renderAgentResult(
    result,
    { expanded: true, isPartial: false },
    theme,
    context,
    200,
  )
    .render(200)
    .join("\n");
  assert.match(expanded, /agent-cloned · run 2/);
  assert.ok(
    expanded.indexOf("Create review") <
      expanded.indexOf("Resume implementation"),
  );
});

function detailRun(index: number): AgentRun {
  const value = run();
  value.label = `task-${index}`;
  value.agentId = `agent-${index}`;
  value.runIndex = index + 1;
  value.status = "completed";
  value.prompt = `prompt-${index}`;
  value.output = `output-${index}`;
  return value;
}

function clickEvent(y: number): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 0,
    y,
    screenX: 0,
    screenY: y,
    width: 200,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function resultHarness(
  runs: AgentRun[],
  options: {
    expanded?: boolean;
    state?: AgentRendererState;
    theme?: Theme;
    now?: number;
  } = {},
) {
  const state = options.state ?? {};
  let invalidations = 0;
  const component = new AgentResultComponent({
    runs,
    expanded: options.expanded ?? false,
    spinner: "⠋",
    theme: options.theme ?? theme,
    state,
    requestInvalidate: () => {
      invalidations++;
    },
    now: options.now ?? 0,
    defaultWidth: 200,
  });
  return {
    component,
    state,
    get invalidations() {
      return invalidations;
    },
  };
}

test("collapsed result component renders summary rows plus a hint within the width", () => {
  const runs = [detailRun(0), detailRun(1)];
  assert.deepEqual(resultHarness([]).component.render(200), []);
  for (const width of [1, 2, 3, 40, 200]) {
    const { component } = resultHarness(runs);
    const rows = component.render(width);
    assert.equal(rows.length, runs.length + 1);
    for (const row of rows) assert.ok(visibleWidth(row) <= width);
    if (width === 200) assert.equal(rows[2], AGENT_RESULT_HINT);
    else assert.ok(rows[2]!.length > 0);
  }

  const styledTheme = {
    fg: (_color: string, text: string) => text,
    style: (text: string) => `[accent]${text}`,
  } as unknown as Theme;
  const styled = resultHarness(runs, {
    state: { selectedRunIndex: 1 },
    theme: styledTheme,
  });
  const styledRows = styled.component.render(200);
  assert.ok(styledRows[0]!.startsWith("├─ "));
  assert.ok(styledRows[1]!.startsWith("[accent]"));
  assert.equal(styledRows[2], AGENT_RESULT_HINT);
});

test("clicking a row while collapsed records the selection and defers to the outer toggle", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, { expanded: false });
  assert.equal(harness.component.handleMouse(clickEvent(1)), undefined);
  assert.equal(harness.state.selectedRunIndex, 1);
  assert.equal(harness.component.handleMouse(clickEvent(0)), undefined);
  assert.equal(harness.state.selectedRunIndex, 0);
  assert.equal(harness.invalidations, 0);
});

test("clicking a row in the default expanded view switches to that run and stops propagation", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, { expanded: true });
  const before = harness.component.render(200).join("\n");
  assert.match(before, /agent-0 · run 1/);
  assert.match(before, /agent-1 · run 2/);
  assert.match(before, /prompt-0/);
  assert.match(before, /prompt-1/);
  assert.deepEqual(harness.component.handleMouse(clickEvent(1)), {
    handled: true,
  });
  assert.equal(harness.invalidations, 1);
  assert.equal(harness.state.selectedRunIndex, 1);
  const after = harness.component.render(200).join("\n");
  assert.match(after, /agent-1 · run 2/);
  assert.doesNotMatch(after, /agent-0 · run 1/);
  assert.match(after, /prompt-1/);
  assert.doesNotMatch(after, /prompt-0/);
  assert.match(after, /output-1/);
  assert.doesNotMatch(after, /output-0/);
});

test("single-row expanded view switches details when another row is clicked", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, {
    expanded: true,
    state: { selectedRunIndex: 0 },
  });
  const initial = harness.component.render(200).join("\n");
  assert.match(initial, /prompt-0/);
  assert.doesNotMatch(initial, /prompt-1/);
  assert.deepEqual(harness.component.handleMouse(clickEvent(1)), {
    handled: true,
  });
  assert.equal(harness.invalidations, 1);
  const switched = harness.component.render(200).join("\n");
  assert.match(switched, /prompt-1/);
  assert.doesNotMatch(switched, /prompt-0/);
});

test("clicking the selected row collapses by deferring to the outer toggle and keeps selection", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, {
    expanded: true,
    state: { selectedRunIndex: 1 },
  });
  assert.equal(harness.component.handleMouse(clickEvent(1)), undefined);
  assert.equal(harness.invalidations, 0);
  assert.equal(harness.state.selectedRunIndex, 1);
  const rerendered = harness.component.render(200).join("\n");
  assert.match(rerendered, /agent-1 · run 2/);
  assert.match(rerendered, /prompt-1/);
  assert.match(rerendered, /output-1/);
  assert.doesNotMatch(rerendered, /agent-0 · run 1/);
  assert.doesNotMatch(rerendered, /prompt-0/);
  assert.doesNotMatch(rerendered, /output-0/);
});

test("clicking the hint or detail area defers to the outer toggle without changing selection", () => {
  const runs = [detailRun(0), detailRun(1)];
  const expanded = resultHarness(runs, {
    expanded: true,
    state: { selectedRunIndex: 0 },
  });
  for (const y of [runs.length, runs.length + 3, -1]) {
    assert.equal(expanded.component.handleMouse(clickEvent(y)), undefined);
    assert.equal(expanded.state.selectedRunIndex, 0);
  }
  assert.equal(expanded.invalidations, 0);

  const collapsed = resultHarness(runs, {
    expanded: false,
    state: { selectedRunIndex: 1 },
  });
  assert.equal(
    collapsed.component.handleMouse(clickEvent(runs.length)),
    undefined,
  );
  assert.equal(collapsed.state.selectedRunIndex, 1);
  assert.equal(collapsed.invalidations, 0);
});

test("non-click and non-left mouse events are ignored", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, {
    expanded: true,
    state: { selectedRunIndex: 0 },
  });
  const events: TuiMouseEvent[] = [
    { ...clickEvent(1), type: "press" },
    { ...clickEvent(1), type: "release" },
    { ...clickEvent(1), button: "right" },
    { ...clickEvent(1), button: "middle" },
  ];
  for (const event of events) {
    assert.equal(harness.component.handleMouse(event), undefined);
    assert.equal(harness.state.selectedRunIndex, 0);
  }
  assert.equal(harness.invalidations, 0);
});

test("out-of-range selected indices render as the first run without being rewritten", () => {
  const runs = [detailRun(0), detailRun(1)];
  for (const selected of [99, -1]) {
    const harness = resultHarness(runs, {
      expanded: true,
      state: { selectedRunIndex: selected },
    });
    const rendered = harness.component.render(200).join("\n");
    assert.match(rendered, /prompt-0/);
    assert.doesNotMatch(rendered, /prompt-1/);
    assert.match(rendered, /output-0/);
    assert.doesNotMatch(rendered, /output-1/);
    assert.equal(harness.state.selectedRunIndex, selected);
    assert.equal(harness.component.handleMouse(clickEvent(0)), undefined);
    assert.equal(harness.state.selectedRunIndex, selected);
  }
});

test("expanded results render every run detail until a row is clicked", () => {
  const runs = [detailRun(0), detailRun(1)];
  const harness = resultHarness(runs, { expanded: true });
  const rows = harness.component.render(200);
  assert.equal(rows[2], AGENT_RESULT_HINT);
  assert.equal(rows[3], "");
  assert.equal(rows.filter((row) => row === "").length, 2);
  const rendered = rows.join("\n");
  assert.match(rendered, /agent-0 · run 1/);
  assert.match(rendered, /agent-1 · run 2/);
  assert.match(rendered, /prompt-0/);
  assert.match(rendered, /prompt-1/);
  assert.match(rendered, /output-0/);
  assert.match(rendered, /output-1/);
});

test("clicking a row does not affect the animation timer", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const first = runningRun();
  const second = { ...runningRun(), label: "research" };
  const context: {
    state: AgentRendererState;
    invalidations: number;
    invalidate(): void;
  } = {
    state: {},
    invalidations: 0,
    invalidate() {
      this.invalidations++;
    },
  };
  const result: AgentToolResult<AgentToolDetails> = {
    content: [{ type: "text", text: "" }],
    details: { mode: "create", results: [first, second], isError: false },
  };
  const component = renderAgentResult(
    result,
    { expanded: false, isPartial: true },
    theme,
    context,
    200,
  );
  const timer = context.state.timer;
  assert.ok(timer);
  assert.equal(component.handleMouse?.(clickEvent(1)), undefined);
  assert.equal(context.state.selectedRunIndex, 1);
  assert.equal(context.state.timer, timer);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  const rendered = renderAgentResult(
    result,
    { expanded: false, isPartial: true },
    theme,
    context,
    200,
  )
    .render(200)
    .join("\n");
  assert.match(rendered, /⠙ N Explore/);
  assert.equal(context.state.timer, timer);
});

function missingFieldRun(): AgentRun {
  const broken = { ...run() } as Record<string, unknown>;
  delete broken.metrics;
  delete broken.agentType;
  delete broken.activities;
  delete broken.requestedModel;
  delete broken.requestedThinking;
  delete broken.effectiveModel;
  delete broken.effectiveThinking;
  return broken as unknown as AgentRun;
}

test("missing or non-array details.results falls back to content text", () => {
  const fallbackDetails: unknown[] = [
    undefined,
    { mode: "create", isError: false },
    { mode: "create", results: null, isError: false },
    { mode: "create", results: "broken", isError: false },
  ];
  for (const details of fallbackDetails) {
    const result: AgentToolResult<AgentToolDetails> = {
      content: [{ type: "text", text: "fallback text" }],
      details: details as AgentToolDetails,
    };
    const context = { state: {} as AgentRendererState, invalidate: () => {} };
    const rendered = renderAgentResult(
      result,
      { expanded: false, isPartial: true },
      theme,
      context,
      200,
    )
      .render(200)
      .join("\n");
    assert.equal(rendered.trimEnd(), "fallback text");
    assert.equal(context.state.timer, undefined);
  }
});

test("runs missing metrics, agentType, activities and model fields render safely", () => {
  const broken = missingFieldRun();
  const summary = formatRunSummary(broken, 200);
  assert.equal(summary, "✗ N Agent · ? (?) · inspect · — · — · ?/? (?%) · —");
  assert.doesNotMatch(summary, /undefined/);
  assert.equal(formatRunMetrics(broken), "— · — · ?/? (?%) · —");
  assert.equal(formatModelThinking(undefined, undefined), "? (?)");
  assert.doesNotMatch(formatRunList([broken], 200), /undefined/);

  const harness = resultHarness([broken], { expanded: true });
  const rendered = harness.component.render(200).join("\n");
  assert.doesNotMatch(rendered, /undefined/);
  assert.doesNotMatch(rendered, /Activity/);
});

test("unknown status and non-array activities degrade gracefully", () => {
  const value = {
    ...run(),
    status: "weird",
    activities: null,
  } as unknown as AgentRun;
  const summary = formatRunSummary(value, 200);
  assert.match(summary, /^\? N Explore ·/);
  assert.doesNotMatch(summary, /undefined/);
  const harness = resultHarness([value], { expanded: true });
  const rendered = harness.component.render(200).join("\n");
  assert.doesNotMatch(rendered, /Activity/);
});

test("complete runs keep their exact rendered output", () => {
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
  assert.equal(
    formatRunMetrics(value),
    "28 tok/s · 97% · 36.8k/1.0M (4%) · 12s",
  );
  assert.equal(
    formatRunSummary(value, 200),
    "✓ N Explore · model (low) · inspect · 28 tok/s · 97% · 36.8k/1.0M (4%) · 12s",
  );
  assert.equal(formatModelThinking("provider/model", "low"), "model (low)");
  const harness = resultHarness([value], { expanded: false });
  const rows = harness.component.render(200);
  assert.equal(rows.length, 2);
  assert.match(rows[0]!, /^└─ ✓ N Explore · model \(low\) · inspect/);
  assert.equal(rows[1], AGENT_RESULT_HINT);
});

test("agent call titles tolerate partial or malformed streaming arguments", () => {
  const callTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  for (const args of [
    {},
    undefined,
    { subagent_arr: null },
    { subagent_arr: "x" },
  ]) {
    const rendered = renderAgentCall(
      args as unknown as AgentToolInput,
      callTheme,
    )
      .render(80)
      .join("\n")
      .trimEnd();
    assert.match(rendered, /Agent/);
    assert.doesNotMatch(rendered, /undefined/);
  }
});

test("animation timer stops itself after two ticks without a new render", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => t.mock.timers.reset());
  const harness = rendererHarness(runningRun(), false);
  harness.render();
  assert.ok(harness.context.state.timer);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  assert.equal(harness.context.invalidations, 1);
  assert.equal(harness.context.state.idleTicks, 1);
  assert.ok(harness.context.state.timer);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS);
  assert.equal(harness.context.state.timer, undefined);
  assert.equal(harness.context.state.frameIndex, 0);
  assert.equal(harness.context.state.idleTicks, 0);
  assert.equal(harness.context.invalidations, 1);
  t.mock.timers.tick(AGENT_SPINNER_INTERVAL_MS * 3);
  assert.equal(harness.context.invalidations, 1);
});

test("result components are reused and expanded details are memoized until invalidated", (t) => {
  const value = detailRun(0);
  const result = toolResult(value);
  const context: {
    state: AgentRendererState;
    invalidate(): void;
    lastComponent?: ReturnType<typeof renderAgentResult> | undefined;
  } = { state: {}, invalidate() {} };
  const render = () =>
    renderAgentResult(
      result,
      { expanded: true, isPartial: false },
      theme,
      context,
      200,
    );
  const markdownRender = t.mock.method(Markdown.prototype, "render");

  const first = render();
  context.lastComponent = first;
  const firstLines = first.render(200);
  assert.equal(markdownRender.mock.callCount(), 1);

  const second = render();
  assert.equal(second, first);
  assert.deepEqual(second.render(200), firstLines);
  assert.equal(markdownRender.mock.callCount(), 1);

  value.output = "changed-output";
  assert.match(second.render(200).join("\n"), /changed-output/);
  assert.equal(markdownRender.mock.callCount(), 2);

  second.invalidate();
  second.render(200);
  assert.equal(markdownRender.mock.callCount(), 3);
});

test("result hint appends the expand keybinding only when context provides keyHint", () => {
  const result: AgentToolResult<AgentToolDetails> = {
    content: [{ type: "text", text: "" }],
    details: {
      mode: "create",
      results: [detailRun(0), detailRun(1)],
      isError: false,
    },
  };
  const withoutHint = renderAgentResult(
    result,
    { expanded: false, isPartial: false },
    theme,
    { state: {}, invalidate: () => {} },
    200,
  ).render(200);
  assert.equal(withoutHint[2], AGENT_RESULT_HINT);

  const calls: Array<[string, string]> = [];
  const withHint = renderAgentResult(
    result,
    { expanded: false, isPartial: false },
    theme,
    {
      state: {},
      invalidate: () => {},
      keyHint: (keybinding: string, description: string) => {
        calls.push([keybinding, description]);
        return "ctrl+o to expand";
      },
    },
    200,
  ).render(200);
  assert.equal(withHint[2], `${AGENT_RESULT_HINT} · ctrl+o to expand`);
  assert.deepEqual(calls[0], ["app.tools.expand", "to expand"]);
});
