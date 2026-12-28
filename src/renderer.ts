import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  Text,
  truncateToWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { AgentRun, AgentToolDetails, AgentToolInput } from "./types.ts";

export const AGENT_SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;
export const AGENT_SPINNER_INTERVAL_MS = 80;
/** 连续多少个 tick 没有新的 renderAgentResult 调用后动画定时器自停。 */
export const AGENT_SPINNER_IDLE_TICKS = 2;
export const AGENT_RESULT_HINT = "click a row to view its details";

export interface AgentRendererState {
  timer?: NodeJS.Timeout | undefined;
  frameIndex?: number;
  /** 用户点击选中的 run 索引；undefined 表示从未点击，展开时显示全部 run（旧行为）。 */
  selectedRunIndex?: number | undefined;
  /** renderAgentResult 调用次数；定时器据此判断该行是否仍在被渲染。 */
  renderCount?: number | undefined;
  lastTickRenderCount?: number | undefined;
  idleTicks?: number | undefined;
}

interface RendererContext {
  state: AgentRendererState;
  invalidate(): void;
  lastComponent?: Component | undefined;
  keyHint?(keybinding: string, description: string): string;
}

function validNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function formatTokens(value: number | undefined): string {
  if (!validNumber(value)) return "?";
  if (value < 1000) return String(Math.round(value));
  if (value < 10_000) return `${(value / 1000).toFixed(1)}k`;
  if (value < 1_000_000) {
    return value % 1000 === 0
      ? `${Math.round(value / 1000)}k`
      : `${(value / 1000).toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function formatDuration(milliseconds: number | undefined): string {
  if (!validNumber(milliseconds)) return "—";
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

function elapsedMilliseconds(run: AgentRun, now: number): number | undefined {
  if (run.status === "queued" || !run.startedAt) return undefined;
  if (run.status === "running") {
    const started = Date.parse(run.startedAt);
    if (Number.isFinite(started)) return Math.max(0, now - started);
  }
  const executionMs = run.metrics?.executionMs;
  return validNumber(executionMs) ? executionMs : undefined;
}

export function formatRunMetrics(run: AgentRun, now = Date.now()): string {
  const elapsed = formatDuration(elapsedMilliseconds(run, now));
  const metrics = run.metrics;
  const speed = validNumber(metrics?.tokensPerSecond)
    ? `${Math.round(metrics.tokensPerSecond)} tok/s`
    : "—";
  const cache = validNumber(metrics?.cachePercent)
    ? `${Math.round(metrics.cachePercent)}%`
    : "—";
  const contextTokens = formatTokens(metrics?.contextTokens);
  const contextWindow = formatTokens(metrics?.contextWindow);
  const contextPercent = validNumber(metrics?.contextPercent)
    ? `${Math.round(metrics.contextPercent)}%`
    : "?%";
  return `${speed} · ${cache} · ${contextTokens}/${contextWindow} (${contextPercent}) · ${elapsed}`;
}

export function formatModelThinking(
  model: string | undefined,
  thinking: string | undefined,
): string {
  const modelValue = typeof model === "string" && model ? model : "?";
  const thinkingValue =
    typeof thinking === "string" && thinking ? thinking : "?";
  const separator = modelValue.indexOf("/");
  const modelId = separator >= 0 ? modelValue.slice(separator + 1) : modelValue;
  return `${modelId} (${thinkingValue})`;
}

function runLabel(run: AgentRun): string {
  const legacy = run as AgentRun & { aid?: unknown };
  if (typeof run.label === "string" && run.label) return run.label;
  if (typeof legacy.aid === "string" && legacy.aid) return legacy.aid;
  return "task";
}

export function formatRunSummary(
  run: AgentRun,
  width = 100,
  now = Date.now(),
  spinner = "⠋",
): string {
  const icons: Record<string, string> = {
    queued: "⋯",
    running: spinner,
    completed: "✓",
    failed: "✗",
    aborted: "■",
  };
  const kind = run.kind === "resume" ? "R" : "N";
  const agentType =
    typeof run.agentType === "string" && run.agentType
      ? run.agentType
      : "agent";
  const title = `${icons[run.status] ?? "?"} ${kind} ${agentType.charAt(0).toUpperCase()}${agentType.slice(1)}`;
  const model = run.effectiveModel ?? run.requestedModel;
  const thinking = run.effectiveThinking ?? run.requestedThinking;
  const execution = formatModelThinking(model, thinking);
  const metrics = formatRunMetrics(run, now);
  return truncateToWidth(
    `${title} · ${execution} · ${runLabel(run)} · ${metrics}`,
    width,
  );
}

function prefixTreeItem(summary: string, last: boolean): string {
  const [first, ...rest] = summary.split("\n");
  const branch = last ? "└─ " : "├─ ";
  const continuation = last ? "   " : "│  ";
  return [
    `${branch}${first}`,
    ...rest.map((line) => `${continuation}${line}`),
  ].join("\n");
}

export function formatRunList(
  runs: AgentRun[],
  width = 100,
  now = Date.now(),
  spinner = "⠋",
): string {
  if (runs.length === 0 || width <= 0) return "";
  if (width <= 3) return truncateToWidth("└─ ", width, "");
  const itemWidth = width - 3;
  return runs
    .map((run, index) =>
      prefixTreeItem(
        formatRunSummary(run, itemWidth, now, spinner),
        index === runs.length - 1,
      ),
    )
    .join("\n");
}

function formatRunRow(
  run: AgentRun,
  index: number,
  total: number,
  width: number,
  now: number,
  spinner: string,
): string {
  if (width <= 0) return "";
  if (width <= 3)
    return truncateToWidth(index === total - 1 ? "└─ " : "├─ ", width, "");
  return prefixTreeItem(
    formatRunSummary(run, width - 3, now, spinner),
    index === total - 1,
  );
}

function formatUsage(run: AgentRun): string {
  if (!run.usage) return "usage: —";
  const usage = run.usage;
  return [
    `${run.turns} turn${run.turns === 1 ? "" : "s"}`,
    `↑${formatTokens(usage.input)}`,
    `↓${formatTokens(usage.output)}`,
    `R${formatTokens(usage.cacheRead)}`,
    `W${formatTokens(usage.cacheWrite)}`,
    `$${usage.cost.total.toFixed(4)}`,
  ].join(" ");
}

function formatActivity(run: AgentRun, spinner: string): string[] {
  const activities = Array.isArray(run.activities) ? run.activities : [];
  return activities.map((activity) => {
    let args = "";
    try {
      args = JSON.stringify(activity.args);
    } catch {
      args = String(activity.args);
    }
    if (args.length > 180) args = `${args.slice(0, 177)}...`;
    const icon =
      activity.status === "completed"
        ? "✓"
        : activity.status === "failed"
          ? "✗"
          : spinner;
    return `${icon} ${activity.toolName} ${args}`;
  });
}

export function renderAgentCall(
  args: AgentToolInput,
  theme: Theme,
  context?: { lastComponent?: Component | undefined },
): Component {
  const text =
    context?.lastComponent instanceof Text
      ? context.lastComponent
      : new Text("", 0, 0);
  // Pi 在参数流式阶段会以部分解析对象调用 renderCall，未守卫的访问会抛错并退回通用 fallback。
  const raw = args as { subagent_arr?: unknown } | undefined;
  const tasks = Array.isArray(raw?.subagent_arr) ? raw.subagent_arr : undefined;
  const title = tasks
    ? `Agent ${tasks.length} task${tasks.length === 1 ? "" : "s"}`
    : "Agent";
  text.setText(theme.fg("accent", theme.bold(title)));
  return text;
}

function renderRunDetail(
  run: AgentRun,
  spinner: string,
  theme: Theme,
  width: number,
): string[] {
  const lines: string[] = [];
  const pushText = (text: string) => {
    lines.push(...new Text(text, 0, 0).render(width));
  };
  pushText(
    theme.fg(
      "muted",
      `${run.agentId || "(not created)"} · run ${run.runIndex} · ${formatModelThinking(run.requestedModel, run.requestedThinking)}`,
    ),
  );
  pushText(theme.fg("muted", "─── Prompt ───"));
  pushText(theme.fg("dim", run.prompt));
  if (Array.isArray(run.activities) && run.activities.length > 0) {
    pushText(theme.fg("muted", "─── Activity ───"));
    pushText(formatActivity(run, spinner).join("\n"));
  }
  if (run.error) {
    pushText(theme.fg("error", `${run.error.kind}: ${run.error.message}`));
    if (run.error.stderr) pushText(theme.fg("error", run.error.stderr));
    const diagnostic = run.error.diagnosticPath ?? run.diagnosticPath;
    if (diagnostic) pushText(theme.fg("muted", `Diagnostics: ${diagnostic}`));
  }
  if (run.output) {
    pushText(theme.fg("muted", "─── Output ───"));
    lines.push(
      ...new Markdown(run.output, 0, 0, getMarkdownTheme()).render(width),
    );
  }
  pushText(theme.fg("dim", formatUsage(run)));
  return lines;
}

export interface AgentResultComponentOptions {
  runs: AgentRun[];
  expanded: boolean;
  spinner: string;
  theme: Theme;
  state: AgentRendererState;
  requestInvalidate: () => void;
  hint?: string | undefined;
  now?: number | undefined;
  defaultWidth?: number | undefined;
}

function expandHintText(context: RendererContext): string {
  const keyHint = context.keyHint?.("app.tools.expand", "to expand");
  return keyHint ? `${AGENT_RESULT_HINT} · ${keyHint}` : AGENT_RESULT_HINT;
}

function activitySignature(run: AgentRun): string {
  const activities = Array.isArray(run.activities) ? run.activities : [];
  return JSON.stringify(
    activities.map((activity) => [
      activity.toolName,
      activity.status,
      activity.args,
    ]),
  );
}

/** 覆盖 renderRunDetail 实际读取的全部字段（output 单独按引用比较）。 */
function runDetailKey(run: AgentRun, width: number, spinner: string): string {
  return JSON.stringify([
    width,
    spinner,
    run.agentId,
    run.runIndex,
    run.requestedModel,
    run.requestedThinking,
    run.prompt,
    run.turns,
    run.usage,
    run.error,
    run.diagnosticPath,
    activitySignature(run),
  ]);
}

/** 交互式结果视图：上方是摘要行，下方是被点击 run 的详情。 */
export class AgentResultComponent implements Component {
  private runs: AgentRun[];
  private expanded: boolean;
  private spinner: string;
  private theme: Theme;
  private state: AgentRendererState;
  private requestInvalidate: () => void;
  private hint: string;
  private now: number;
  private defaultWidth: number;
  private readonly detailMemo = new Map<
    number,
    { key: string; output: string | undefined; lines: string[] }
  >();

  constructor(options: AgentResultComponentOptions) {
    this.runs = options.runs;
    this.expanded = options.expanded;
    this.spinner = options.spinner;
    this.theme = options.theme;
    this.state = options.state;
    this.requestInvalidate = options.requestInvalidate;
    this.hint = options.hint ?? AGENT_RESULT_HINT;
    this.now = options.now ?? Date.now();
    this.defaultWidth = options.defaultWidth ?? 100;
    this.update(options);
  }

  update(options: AgentResultComponentOptions): void {
    if (options.theme !== this.theme || options.state !== this.state)
      this.detailMemo.clear();
    this.runs = options.runs;
    this.expanded = options.expanded;
    this.spinner = options.spinner;
    this.theme = options.theme;
    this.state = options.state;
    this.requestInvalidate = options.requestInvalidate;
    this.hint = options.hint ?? AGENT_RESULT_HINT;
    this.now = options.now ?? Date.now();
    this.defaultWidth = options.defaultWidth ?? 100;
  }

  private detailLines(run: AgentRun, index: number, width: number): string[] {
    const key = runDetailKey(run, width, this.spinner);
    const cached = this.detailMemo.get(index);
    if (cached && cached.key === key && cached.output === run.output)
      return cached.lines;
    const lines = renderRunDetail(run, this.spinner, this.theme, width);
    this.detailMemo.set(index, { key, output: run.output, lines });
    return lines;
  }

  private effectiveSelectedIndex(): number | undefined {
    const selected = this.state.selectedRunIndex;
    if (selected === undefined) return undefined;
    if (this.runs.length === 0) return undefined;
    if (
      !Number.isInteger(selected) ||
      selected < 0 ||
      selected >= this.runs.length
    )
      return 0;
    return selected;
  }

  render(width: number): string[] {
    if (this.runs.length === 0) return [];
    const effectiveWidth = Number.isFinite(width) ? width : this.defaultWidth;
    if (effectiveWidth <= 0) return [];
    const selected = this.effectiveSelectedIndex();
    const total = this.runs.length;
    const lines: string[] = [];
    for (let index = 0; index < total; index++) {
      const run = this.runs[index];
      if (!run) continue;
      const row = formatRunRow(
        run,
        index,
        total,
        effectiveWidth,
        this.now,
        this.spinner,
      );
      lines.push(
        index === selected
          ? this.theme.style(row, { fg: "accent", bold: true })
          : row,
      );
    }
    lines.push(
      this.theme.fg("dim", truncateToWidth(this.hint, effectiveWidth, "")),
    );
    if (!this.expanded) return lines;
    if (selected === undefined) {
      for (let index = 0; index < this.runs.length; index++) {
        const run = this.runs[index];
        if (!run) continue;
        lines.push("");
        lines.push(...this.detailLines(run, index, effectiveWidth));
      }
      return lines;
    }
    const selectedRun = this.runs[selected];
    if (selectedRun) {
      lines.push("");
      lines.push(...this.detailLines(selectedRun, selected, effectiveWidth));
    }
    return lines;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "click" || event.button !== "left") return undefined;
    const clicked = event.y;
    if (clicked < 0 || clicked >= this.runs.length) return undefined;
    if (!this.expanded) {
      this.state.selectedRunIndex = clicked;
      return undefined;
    }
    if (this.effectiveSelectedIndex() === clicked) return undefined;
    this.state.selectedRunIndex = clicked;
    this.requestInvalidate();
    return { handled: true };
  }

  invalidate(): void {
    this.detailMemo.clear();
  }
}

export function renderAgentResult(
  result: AgentToolResult<AgentToolDetails>,
  options: { expanded: boolean; isPartial: boolean },
  theme: Theme,
  context: RendererContext,
  width = process.stdout.columns ?? 100,
): Component {
  const details = result.details;
  const runs = details && Array.isArray(details.results) ? details.results : [];
  context.state.renderCount = (context.state.renderCount ?? 0) + 1;
  // Pi 在每次 invalidate 时都会重建结果组件；行级状态必须保留同一个定时器及其帧。
  const animating =
    options.isPartial && runs.some((run) => run?.status === "running");
  if (!animating) {
    if (context.state.timer) clearInterval(context.state.timer);
    context.state.timer = undefined;
    context.state.frameIndex = 0;
    context.state.idleTicks = 0;
  } else if (!context.state.timer) {
    context.state.frameIndex ??= 0;
    context.state.idleTicks = 0;
    context.state.lastTickRenderCount = context.state.renderCount;
    context.state.timer = setInterval(() => {
      const state = context.state;
      const advanced = state.renderCount !== state.lastTickRenderCount;
      state.lastTickRenderCount = state.renderCount;
      state.idleTicks = advanced ? 0 : (state.idleTicks ?? 0) + 1;
      if ((state.idleTicks ?? 0) >= AGENT_SPINNER_IDLE_TICKS) {
        // 该行已不再被 Pi 渲染（行被丢弃或会话替换）：自停，避免 80ms 空转。
        if (state.timer) clearInterval(state.timer);
        state.timer = undefined;
        state.frameIndex = 0;
        state.idleTicks = 0;
        return;
      }
      state.frameIndex =
        ((state.frameIndex ?? 0) + 1) % AGENT_SPINNER_FRAMES.length;
      context.invalidate();
    }, AGENT_SPINNER_INTERVAL_MS);
    context.state.timer.unref?.();
  }
  const spinner = AGENT_SPINNER_FRAMES[context.state.frameIndex ?? 0] ?? "⠋";
  if (runs.length === 0) {
    const content = Array.isArray(result.content)
      ? result.content[0]
      : undefined;
    return new Text(
      content?.type === "text" ? content.text : "Agent: no result",
      0,
      0,
    );
  }
  const componentOptions: AgentResultComponentOptions = {
    runs,
    expanded: options.expanded,
    spinner,
    theme,
    state: context.state,
    requestInvalidate: () => context.invalidate(),
    hint: expandHintText(context),
    now: Date.now(),
    defaultWidth: width,
  };
  const component =
    context.lastComponent instanceof AgentResultComponent
      ? context.lastComponent
      : new AgentResultComponent(componentOptions);
  component.update(componentOptions);
  return component;
}
