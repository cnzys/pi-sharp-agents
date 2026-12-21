import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { AgentRun, AgentToolDetails, AgentToolInput } from "./types.ts";

export const AGENT_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const AGENT_SPINNER_INTERVAL_MS = 80;

export interface AgentRendererState {
	timer?: NodeJS.Timeout | undefined;
	frameIndex?: number;
}

interface RendererContext {
	state: AgentRendererState;
	invalidate(): void;
}

function validNumber(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function formatTokens(value: number | undefined): string {
	if (!validNumber(value)) return "?";
	if (value < 1000) return String(Math.round(value));
	if (value < 10_000) return `${(value / 1000).toFixed(1)}k`;
	if (value < 1_000_000) {
		return value % 1000 === 0 ? `${Math.round(value / 1000)}k` : `${(value / 1000).toFixed(1)}k`;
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
	return validNumber(run.metrics.executionMs) ? run.metrics.executionMs : undefined;
}

export function formatRunMetrics(run: AgentRun, now = Date.now()): string {
	const elapsed = formatDuration(elapsedMilliseconds(run, now));
	const speed = validNumber(run.metrics.tokensPerSecond)
		? `${Math.round(run.metrics.tokensPerSecond)} tok/s`
		: "—";
	const cache = validNumber(run.metrics.cachePercent) ? `${Math.round(run.metrics.cachePercent)}%` : "—";
	const contextTokens = formatTokens(run.metrics.contextTokens);
	const contextWindow = formatTokens(run.metrics.contextWindow);
	const contextPercent = validNumber(run.metrics.contextPercent) ? `${Math.round(run.metrics.contextPercent)}%` : "?%";
	return `${speed} · ${cache} · ${contextTokens}/${contextWindow} (${contextPercent}) · ${elapsed}`;
}

export function formatModelThinking(model: string, thinking: string): string {
	const separator = model.indexOf("/");
	const modelId = separator >= 0 ? model.slice(separator + 1) : model;
	return `${modelId} (${thinking})`;
}

function runLabel(run: AgentRun): string {
	const legacy = run as AgentRun & { aid?: unknown };
	if (typeof run.label === "string" && run.label) return run.label;
	if (typeof legacy.aid === "string" && legacy.aid) return legacy.aid;
	return "task";
}

export function formatRunSummary(run: AgentRun, width = 100, now = Date.now(), spinner = "⠋"): string {
	const icons: Record<AgentRun["status"], string> = {
		queued: "⋯",
		running: spinner,
		completed: "✓",
		failed: "✗",
		aborted: "■",
	};
	const kind = run.kind === "resume" ? "R" : "N";
	const title = `${icons[run.status]} ${kind} ${run.agentType.charAt(0).toUpperCase()}${run.agentType.slice(1)}`;
	const model = run.effectiveModel ?? run.requestedModel;
	const thinking = run.effectiveThinking ?? run.requestedThinking;
	const execution = formatModelThinking(model, thinking);
	const metrics = formatRunMetrics(run, now);
	return truncateToWidth(`${title} · ${execution} · ${runLabel(run)} · ${metrics}`, width);
}

function prefixTreeItem(summary: string, last: boolean): string {
	const [first, ...rest] = summary.split("\n");
	const branch = last ? "└─ " : "├─ ";
	const continuation = last ? "   " : "│  ";
	return [`${branch}${first}`, ...rest.map((line) => `${continuation}${line}`)].join("\n");
}

export function formatRunList(runs: AgentRun[], width = 100, now = Date.now(), spinner = "⠋"): string {
	if (runs.length === 0 || width <= 0) return "";
	if (width <= 3) return truncateToWidth("└─ ", width, "");
	const itemWidth = width - 3;
	return runs
		.map((run, index) => prefixTreeItem(formatRunSummary(run, itemWidth, now, spinner), index === runs.length - 1))
		.join("\n");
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
	return run.activities.map((activity) => {
		let args = "";
		try {
			args = JSON.stringify(activity.args);
		} catch {
			args = String(activity.args);
		}
		if (args.length > 180) args = `${args.slice(0, 177)}...`;
		const icon = activity.status === "completed" ? "✓" : activity.status === "failed" ? "✗" : spinner;
		return `${icon} ${activity.toolName} ${args}`;
	});
}

export function renderAgentCall(args: AgentToolInput, theme: Theme): Component {
	const count = args.subagent_arr?.length ?? 0;
	const title = args.resume
		? `Agent resume ${args.label?.trim() || args.resume}`
		: `Agent ${count} task${count === 1 ? "" : "s"}`;
	return new Text(theme.fg("accent", theme.bold(title)), 0, 0);
}

export function renderAgentResult(
	result: AgentToolResult<AgentToolDetails>,
	options: { expanded: boolean; isPartial: boolean },
	theme: Theme,
	context: RendererContext,
	width = process.stdout.columns ?? 100,
): Component {
	const details = result.details;
	// Pi rebuilds the result component on every invalidate; the row-local state must retain one timer and its frame.
	const animating = options.isPartial && (details?.results.some((run) => run.status === "running") ?? false);
	if (!animating) {
		if (context.state.timer) clearInterval(context.state.timer);
		context.state.timer = undefined;
		context.state.frameIndex = 0;
	} else if (!context.state.timer) {
		context.state.frameIndex ??= 0;
		context.state.timer = setInterval(() => {
			context.state.frameIndex = ((context.state.frameIndex ?? 0) + 1) % AGENT_SPINNER_FRAMES.length;
			context.invalidate();
		}, AGENT_SPINNER_INTERVAL_MS);
		context.state.timer.unref();
	}
	const spinner = AGENT_SPINNER_FRAMES[context.state.frameIndex ?? 0] ?? "⠋";
	if (!details || details.results.length === 0) {
		const content = result.content[0];
		return new Text(content?.type === "text" ? content.text : "Agent: no result", 0, 0);
	}
	if (!options.expanded) {
		return new Text(formatRunList(details.results, width, Date.now(), spinner), 0, 0);
	}

	const container = new Container();
	for (const [index, run] of details.results.entries()) {
		if (index > 0) container.addChild(new Spacer(1));
		container.addChild(new Text(formatRunSummary(run, width, Date.now(), spinner), 0, 0));
		container.addChild(
			new Text(
				theme.fg(
					"muted",
					`${run.agentId || "(not created)"} · run ${run.runIndex} · ${formatModelThinking(run.requestedModel, run.requestedThinking)}`,
				),
				0,
				0,
			),
		);
		container.addChild(new Text(theme.fg("muted", "─── Prompt ───"), 0, 0));
		container.addChild(new Text(theme.fg("dim", run.prompt), 0, 0));
		if (run.activities.length > 0) {
			container.addChild(new Text(theme.fg("muted", "─── Activity ───"), 0, 0));
			container.addChild(new Text(formatActivity(run, spinner).join("\n"), 0, 0));
		}
		if (run.error) {
			container.addChild(new Text(theme.fg("error", `${run.error.kind}: ${run.error.message}`), 0, 0));
			if (run.error.stderr) container.addChild(new Text(theme.fg("error", run.error.stderr), 0, 0));
			const diagnostic = run.error.diagnosticPath ?? run.diagnosticPath;
			if (diagnostic) container.addChild(new Text(theme.fg("muted", `Diagnostics: ${diagnostic}`), 0, 0));
		}
		if (run.output) {
			container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
			container.addChild(new Markdown(run.output, 0, 0, getMarkdownTheme()));
		}
		container.addChild(new Text(theme.fg("dim", formatUsage(run)), 0, 0));
	}
	return container;
}
