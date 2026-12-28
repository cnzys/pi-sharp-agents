import {
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { createWriteStream, existsSync, type WriteStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  calculateContextTokens,
  estimateTokens,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  BUILTIN_SUBAGENT_EXTENSIONS,
  CHILD_EXCLUDED_TOOLS,
  REWIND_DISABLED_ENV,
  PROCESS_KILL_GRACE_MS,
  RUN_SERVICE_TOOL_NAME,
  STREAM_UPDATE_INTERVAL_MS,
  SUBAGENT_ENV,
} from "./constants.ts";
import type {
  AgentRun,
  ExecutionRequest,
  FailureKind,
  ProcessExecutor,
  ToolActivity,
} from "./types.ts";

export interface PiInvocation {
  command: string;
  args: string[];
}

export type PiSpawnFunction = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;
export type PiTerminationFunction = (
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
) => void;

export interface PiProcessExecutorOptions {
  spawn?: PiSpawnFunction;
  resolveInvocation?: (args: string[]) => PiInvocation;
  /** 以 Unix 毫秒计的挂钟时间。测试也可用它推进时长指标。 */
  now?: () => number;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
  terminate?: PiTerminationFunction;
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
  closedAt?: number;
}

type TerminationReason = "aborted" | "timeout";

interface ActiveRun {
  child?: ChildProcess;
  closed: boolean;
  terminationReason?: TerminationReason;
  killStarted: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  stop: (reason: TerminationReason) => void;
  done: Promise<void>;
}

interface Collector {
  request: ExecutionRequest;
  run: AgentRun;
  contextWindow: number | undefined;
  contextUsageTokens: number | undefined;
  contextTrailingTokens: number;
  startedAt: number;
  generationMs: number;
  generationStartedAt: number | undefined;
  decodeStartedAt: number | undefined;
  decodeElapsedMs: number;
  decodeOutputTokens: number;
  terminationAt: number | undefined;
  liveText: Map<number, string>;
  liveAssistant: boolean;
  assistantMessages: number;
  turnEnds: number;
  lastAssistant: AssistantMessage | undefined;
  lastNonEmptyOutput: string;
  mismatchedModel: string | undefined;
  agentSettledAborted: boolean;
  emit: (at: number) => void;
}

type EventRecord = Record<string, unknown>;

function errorFrom(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function isRecord(value: unknown): value is EventRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const input = nonNegativeNumber(value.input);
  const output = nonNegativeNumber(value.output);
  const cacheRead = nonNegativeNumber(value.cacheRead);
  const cacheWrite = nonNegativeNumber(value.cacheWrite);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return undefined;
  }

  const rawCost = isRecord(value.cost) ? value.cost : {};
  const usage: Usage = {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens:
      nonNegativeNumber(value.totalTokens) ??
      input + output + cacheRead + cacheWrite,
    cost: {
      input: nonNegativeNumber(rawCost.input) ?? 0,
      output: nonNegativeNumber(rawCost.output) ?? 0,
      cacheRead: nonNegativeNumber(rawCost.cacheRead) ?? 0,
      cacheWrite: nonNegativeNumber(rawCost.cacheWrite) ?? 0,
      total: nonNegativeNumber(rawCost.total) ?? 0,
      ...(typeof rawCost.totalFromProvider === "boolean"
        ? { totalFromProvider: rawCost.totalFromProvider }
        : {}),
    },
  };
  for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
    const number = nonNegativeNumber(value[key]);
    if (number !== undefined) usage[key] = number;
  }
  return usage;
}

function addUsage(total: Usage | undefined, delta: Usage): Usage {
  if (!total) return { ...delta, cost: { ...delta.cost } };
  const combined: Usage = {
    input: total.input + delta.input,
    output: total.output + delta.output,
    cacheRead: total.cacheRead + delta.cacheRead,
    cacheWrite: total.cacheWrite + delta.cacheWrite,
    totalTokens: total.totalTokens + delta.totalTokens,
    cost: {
      input: total.cost.input + delta.cost.input,
      output: total.cost.output + delta.cost.output,
      cacheRead: total.cost.cacheRead + delta.cost.cacheRead,
      cacheWrite: total.cost.cacheWrite + delta.cost.cacheWrite,
      total: total.cost.total + delta.cost.total,
      totalFromProvider:
        total.cost.totalFromProvider === true &&
        delta.cost.totalFromProvider === true,
    },
  };
  for (const key of ["cacheWrite1h", "reasoning", "imageOutput"] as const) {
    if (total[key] !== undefined || delta[key] !== undefined) {
      combined[key] = (total[key] ?? 0) + (delta[key] ?? 0);
    }
  }
  return combined;
}

function messageText(message: AssistantMessage): string {
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter(
      (part) =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => (part as { text: string }).text)
    .join("");
}

function liveText(blocks: Map<number, string>): string {
  return [...blocks.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join("");
}

function toolResultText(result: unknown): string | undefined {
  if (typeof result === "string") return result;
  if (!isRecord(result) || !Array.isArray(result.content)) return undefined;
  const parts = result.content.filter(
    (part): part is { type: "text"; text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string",
  );
  return parts.length > 0 ? parts.map((part) => part.text).join("") : undefined;
}

function effectiveModel(message: AssistantMessage): string | undefined {
  if (typeof message.model !== "string" || !message.model) return undefined;
  return typeof message.provider === "string" && message.provider
    ? `${message.provider}/${message.model}`
    : message.model;
}

function updateContextMetrics(
  collector: Collector,
  contextTokens: number | undefined,
): void {
  const { metrics } = collector.run;
  if (contextTokens === undefined) {
    delete metrics.contextTokens;
    delete metrics.contextPercent;
  } else {
    metrics.contextTokens = contextTokens;
  }
  if (
    collector.contextWindow !== undefined &&
    Number.isFinite(collector.contextWindow) &&
    collector.contextWindow > 0
  ) {
    metrics.contextWindow = collector.contextWindow;
    if (contextTokens === undefined) delete metrics.contextPercent;
    else
      metrics.contextPercent = (contextTokens / collector.contextWindow) * 100;
  } else {
    delete metrics.contextWindow;
    delete metrics.contextPercent;
  }
}

function refreshContextMetrics(collector: Collector): void {
  const contextTokens =
    collector.contextUsageTokens === undefined
      ? undefined
      : collector.contextUsageTokens + collector.contextTrailingTokens;
  updateContextMetrics(collector, contextTokens);
}

function updateLatestUsageMetrics(
  collector: Collector,
  message: AssistantMessage,
  usage: Usage,
): void {
  const { metrics } = collector.run;
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  metrics.promptTokens = promptTokens;
  metrics.cacheRead = usage.cacheRead;
  if (promptTokens > 0)
    metrics.cachePercent = (usage.cacheRead / promptTokens) * 100;
  else delete metrics.cachePercent;

  // 与 Pi 的上下文核算保持一致：失败与被中断的响应不替换最近一次有效的上下文快照，
  // 但其用量仍计入花费。
  if (message.stopReason === "error" || message.stopReason === "aborted")
    return;
  const contextTokens = calculateContextTokens(usage);
  if (contextTokens <= 0) return;
  collector.contextUsageTokens = contextTokens;
  collector.contextTrailingTokens = 0;
  refreshContextMetrics(collector);
}

function runMetricsGeneration(collector: Collector, at: number): void {
  const inProgress =
    collector.generationStartedAt === undefined
      ? 0
      : Math.max(0, at - collector.generationStartedAt);
  collector.run.metrics.generationMs = collector.generationMs + inProgress;
}

function closeGeneration(
  collector: Collector,
  at: number,
  authoritativeDurationMs?: number,
): void {
  if (collector.generationStartedAt === undefined) return;
  collector.generationMs +=
    authoritativeDurationMs !== undefined
      ? authoritativeDurationMs
      : Math.max(0, at - collector.generationStartedAt);
  collector.generationStartedAt = undefined;
  collector.run.metrics.generationMs = collector.generationMs;
}

function activityFor(
  collector: Collector,
  event: EventRecord,
): ToolActivity | undefined {
  if (
    typeof event.toolCallId !== "string" ||
    typeof event.toolName !== "string"
  )
    return undefined;
  let activity = collector.run.activities.find(
    (item) => item.toolCallId === event.toolCallId,
  );
  if (!activity) {
    activity = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.args,
      status: "running",
    };
    collector.run.activities.push(activity);
  }
  activity.toolName = event.toolName;
  if (event.args !== undefined) activity.args = event.args;
  return activity;
}

function processEvent(
  collector: Collector,
  event: EventRecord,
  at: number,
): void {
  const { run } = collector;
  switch (event.type) {
    case "message_start": {
      if (!isRecord(event.message) || event.message.role !== "assistant") break;
      closeGeneration(collector, at);
      const message = event.message as unknown as AssistantMessage;
      collector.liveAssistant = true;
      collector.liveText = new Map();
      if (Array.isArray(message.content)) {
        message.content.forEach((part, index) => {
          if (
            isRecord(part) &&
            part.type === "text" &&
            typeof part.text === "string"
          ) {
            collector.liveText.set(index, part.text);
          }
        });
      }
      collector.generationStartedAt = at;
      collector.decodeStartedAt = undefined;
      run.output = liveText(collector.liveText);
      run.metrics.outputTokens = run.usage?.output ?? 0;
      break;
    }
    case "message_update": {
      const update = event.assistantMessageEvent;
      if (!isRecord(update)) break;
      if (!collector.liveAssistant) {
        collector.liveAssistant = true;
        collector.liveText = new Map();
        collector.generationStartedAt = at;
        collector.decodeStartedAt = undefined;
        run.output = "";
      }
      if (
        collector.decodeStartedAt === undefined &&
        (update.type === "thinking_delta" ||
          update.type === "text_delta" ||
          update.type === "toolcall_delta") &&
        typeof update.delta === "string" &&
        update.delta.length > 0
      ) {
        collector.decodeStartedAt = at;
      }
      const contentIndex =
        typeof update.contentIndex === "number" &&
        Number.isInteger(update.contentIndex) &&
        update.contentIndex >= 0
          ? update.contentIndex
          : undefined;
      if (contentIndex !== undefined) {
        if (update.type === "text_start")
          collector.liveText.set(contentIndex, "");
        if (update.type === "text_delta" && typeof update.delta === "string") {
          collector.liveText.set(
            contentIndex,
            (collector.liveText.get(contentIndex) ?? "") + update.delta,
          );
        }
        if (update.type === "text_end" && typeof update.content === "string") {
          collector.liveText.set(contentIndex, update.content);
        }
      }
      run.output = liveText(collector.liveText);
      const streamingUsage = normalizeUsage(event.usage);
      if (streamingUsage) {
        run.metrics.outputTokens =
          (run.usage?.output ?? 0) + streamingUsage.output;
      }
      break;
    }
    case "message_end": {
      if (!isRecord(event.message)) break;
      if (event.message.role === "toolResult") {
        if (collector.contextUsageTokens !== undefined) {
          collector.contextTrailingTokens += estimateTokens(
            event.message as unknown as AgentMessage,
          );
          refreshContextMetrics(collector);
        }
        break;
      }
      if (event.message.role !== "assistant") break;
      const message = event.message as unknown as AssistantMessage;
      closeGeneration(collector, at, nonNegativeNumber(message.durationMs));
      collector.liveAssistant = false;
      collector.liveText.clear();
      collector.lastAssistant = message;
      collector.assistantMessages++;
      run.turns = Math.max(collector.assistantMessages, collector.turnEnds);
      const authoritativeOutput = messageText(message);
      run.output = authoritativeOutput;
      if (authoritativeOutput.length > 0)
        collector.lastNonEmptyOutput = authoritativeOutput;

      const actualModel = effectiveModel(message);
      if (actualModel) {
        run.effectiveModel = actualModel;
        if (
          actualModel !== collector.request.record.requestedModel &&
          !collector.mismatchedModel
        ) {
          collector.mismatchedModel = actualModel;
        }
      }
      if (typeof message.thinkingLevel === "string")
        run.effectiveThinking = message.thinkingLevel;

      const usage = normalizeUsage(message.usage);
      if (usage) {
        run.usage = addUsage(run.usage, usage);
        run.metrics.outputTokens = run.usage.output;
        updateLatestUsageMetrics(collector, message, usage);
      }
      const decodeMs =
        collector.decodeStartedAt === undefined
          ? undefined
          : at - collector.decodeStartedAt;
      const completedForSpeed =
        message.stopReason === "stop" ||
        message.stopReason === "toolUse" ||
        message.stopReason === "length";
      if (
        collector.terminationAt === undefined &&
        completedForSpeed &&
        usage !== undefined &&
        usage.output > 0 &&
        decodeMs !== undefined &&
        decodeMs > 0
      ) {
        collector.decodeElapsedMs += decodeMs;
        collector.decodeOutputTokens += usage.output;
        run.metrics.tokensPerSecond =
          (collector.decodeOutputTokens * 1000) / collector.decodeElapsedMs;
      }
      collector.decodeStartedAt = undefined;
      break;
    }
    case "turn_end":
      collector.turnEnds++;
      run.turns = Math.max(collector.assistantMessages, collector.turnEnds);
      break;
    case "agent_settled":
      collector.agentSettledAborted = event.aborted === true;
      break;
    case "tool_execution_start":
      activityFor(collector, event);
      break;
    case "tool_execution_update": {
      const activity = activityFor(collector, event);
      const output = toolResultText(event.partialResult);
      if (activity && output !== undefined) activity.output = output;
      break;
    }
    case "tool_execution_end": {
      const activity = activityFor(collector, event);
      if (activity) {
        activity.status = event.isError === true ? "failed" : "completed";
        const output = toolResultText(event.result);
        if (output !== undefined) activity.output = output;
      }
      break;
    }
    case "compaction_end": {
      if (event.aborted === true || !isRecord(event.result)) break;
      const estimatedTokensAfter = nonNegativeNumber(
        event.result.estimatedTokensAfter,
      );
      collector.contextUsageTokens = estimatedTokensAfter;
      collector.contextTrailingTokens = 0;
      refreshContextMetrics(collector);
      break;
    }
  }
  collector.emit(at);
}

const calibrateExtensionPath = fileURLToPath(
  new URL("./calibrate-extension.ts", import.meta.url),
);
const runServiceExtensionPath = fileURLToPath(
  new URL("./run-service-extension.ts", import.meta.url),
);

function childEnvironment(): NodeJS.ProcessEnv {
  // 展开 process.env 只有在主 Agent 设置过 run-service 凭据时才会保留它们。
  return {
    ...process.env,
    [SUBAGENT_ENV]: "1",
    [REWIND_DISABLED_ENV]: "1",
  };
}

function buildArguments(request: ExecutionRequest): string[] {
  const { record } = request;
  const args = [
    "--no-extensions",
    "--mode",
    "json",
    "-p",
    "--session-dir",
    record.sessionDir,
    "--session-id",
    record.id,
    "--model",
    record.requestedModel,
    "--thinking",
    record.requestedThinking,
  ];
  // Pi 的 --no-extensions 也会禁用内置扩展，因此只恢复固定集合与批准的来源。
  const extensions = new Set([
    ...BUILTIN_SUBAGENT_EXTENSIONS,
    calibrateExtensionPath,
    runServiceExtensionPath,
    ...request.extensions,
  ]);
  for (const extension of extensions) args.push("-e", extension);
  if (record.projectTrusted === true) args.push("--approve");
  if (request.forkFromSessionFile)
    args.push("--fork", request.forkFromSessionFile);
  const tools =
    record.agentSnapshot.tools === undefined
      ? undefined
      : [...new Set([...record.agentSnapshot.tools, RUN_SERVICE_TOOL_NAME])];
  if (tools !== undefined) args.push("--tools", tools.join(","));
  args.push(
    "--exclude-tools",
    CHILD_EXCLUDED_TOOLS.join(","),
    "--append-system-prompt",
    record.snapshotPath,
  );
  return args;
}

function defaultInvocation(args: string[]): PiInvocation {
  const currentScript = process.argv[1];
  const isBunVirtualScript =
    currentScript !== undefined &&
    (currentScript.startsWith("/$bunfs/root/") ||
      /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtualScript && existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const executableName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(executableName))
    return { command: process.execPath, args };
  return { command: "pi", args };
}

function resetRun(run: AgentRun, startedAt: number): void {
  run.status = "running";
  run.output = "";
  delete run.error;
  delete run.effectiveModel;
  delete run.effectiveThinking;
  delete run.usage;
  run.turns = 0;
  run.activities = [];
  run.metrics = { executionMs: 0, generationMs: 0, outputTokens: 0 };
  delete run.sessionFile;
  run.startedAt = new Date(startedAt).toISOString();
  delete run.finishedAt;
}

function closeWriteStream(stream: WriteStream): Promise<void> {
  if (stream.closed || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once("close", resolve);
    stream.end();
  });
}

export class PiProcessExecutor implements ProcessExecutor {
  private readonly spawnProcess: PiSpawnFunction;
  private readonly resolveInvocation: (args: string[]) => PiInvocation;
  private readonly now: () => number;
  private readonly killGraceMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly customTerminate: PiTerminationFunction | undefined;
  private readonly active = new Map<string, ActiveRun>();

  constructor(options: PiProcessExecutorOptions = {}) {
    this.spawnProcess =
      options.spawn ??
      ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.resolveInvocation = options.resolveInvocation ?? defaultInvocation;
    this.now = options.now ?? Date.now;
    this.killGraceMs = options.killGraceMs ?? PROCESS_KILL_GRACE_MS;
    this.platform = options.platform ?? process.platform;
    this.customTerminate = options.terminate;
  }

  activeCount(): number {
    return this.active.size;
  }

  async cancel(agentId: string): Promise<void> {
    const active = this.active.get(agentId);
    if (!active) return;
    active.stop("aborted");
    await active.done;
  }

  async cancelAll(): Promise<void> {
    await Promise.all(
      [...this.active.keys()].map((agentId) => this.cancel(agentId)),
    );
  }

  async execute(
    request: ExecutionRequest,
    signal: AbortSignal | undefined,
  ): Promise<AgentRun> {
    const { run } = request;
    const startedAt = this.now();
    resetRun(run, startedAt);
    if (this.active.has(run.agentId)) {
      run.status = "failed";
      run.error = {
        kind: "resume_busy",
        message: `agent "${run.agentId}" 已有活动进程`,
      };
      run.finishedAt = new Date(this.now()).toISOString();
      return run;
    }

    let done!: () => void;
    const active: ActiveRun = {
      closed: false,
      killStarted: false,
      stop: () => {},
      done: new Promise<void>((resolve) => {
        done = resolve;
      }),
    };
    this.active.set(run.agentId, active);

    const resolvedSessionDir = path.resolve(
      request.record.cwd,
      request.record.sessionDir,
    );
    const runDiagnosticsDir = path.join(resolvedSessionDir, "runs");
    const safeRunIndex = String(run.runIndex).replace(/[^A-Za-z0-9._-]/g, "_");
    const diagnosticPath = path.join(
      runDiagnosticsDir,
      `run-${safeRunIndex}.events.jsonl`,
    );
    const diagnosticDetailsPath = path.join(
      runDiagnosticsDir,
      `run-${safeRunIndex}.diagnostics.jsonl`,
    );
    run.diagnosticPath = diagnosticPath;

    let rawEvents: WriteStream | undefined;
    let diagnosticDetails: WriteStream | undefined;
    let persistenceError: Error | undefined;
    let setupError: Error | undefined;
    let setupErrorKind: FailureKind = "unknown_failure";
    let stderr = "";
    let outcome: ProcessOutcome = { code: null, signal: null };
    let updateTimer: ReturnType<typeof setInterval> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let abortListener: (() => void) | undefined;

    const writeDiagnostic = (record: EventRecord) => {
      if (
        diagnosticDetails &&
        !diagnosticDetails.destroyed &&
        !diagnosticDetails.writableEnded
      ) {
        diagnosticDetails.write(`${JSON.stringify(record)}\n`);
      }
    };
    const monitorStream = (stream: WriteStream) => {
      stream.on("error", (error) => {
        persistenceError ??= error;
      });
    };

    const collector: Collector = {
      request,
      run,
      contextWindow: request.record.contextWindow,
      contextUsageTokens: undefined,
      contextTrailingTokens: 0,
      startedAt,
      generationMs: 0,
      generationStartedAt: undefined,
      decodeStartedAt: undefined,
      decodeElapsedMs: 0,
      decodeOutputTokens: 0,
      terminationAt: undefined,
      liveText: new Map(),
      liveAssistant: false,
      assistantMessages: 0,
      turnEnds: 0,
      lastAssistant: undefined,
      lastNonEmptyOutput: "",
      mismatchedModel: undefined,
      agentSettledAborted: false,
      emit: (at: number) => {
        run.metrics.executionMs = Math.max(0, at - startedAt);
        runMetricsGeneration(collector, at);
        try {
          request.onUpdate?.(run);
        } catch (error) {
          writeDiagnostic({
            type: "diagnostic",
            kind: "update_error",
            message: errorFrom(error).message,
          });
        }
      },
    };

    updateTimer = setInterval(
      () => collector.emit(this.now()),
      STREAM_UPDATE_INTERVAL_MS,
    );
    updateTimer.unref?.();

    const terminate = (
      child: ChildProcess,
      signalToSend: "SIGTERM" | "SIGKILL",
    ) => {
      try {
        if (this.customTerminate) {
          this.customTerminate(child, signalToSend);
          return;
        }
        if (this.platform === "win32") {
          if (child.pid !== undefined) {
            // Node 无法向 Windows 进程树发信号。立即强杀整棵树，
            // 避免根进程已终止但其工具子进程在宽限计时器触发前残留。
            const killer = nodeSpawn(
              "taskkill",
              ["/pid", String(child.pid), "/T", "/F"],
              {
                stdio: "ignore",
                windowsHide: true,
              },
            );
            killer.once("error", () => child.kill(signalToSend));
            killer.once("exit", (code) => {
              if (
                code !== 0 &&
                child.exitCode === null &&
                child.signalCode === null
              )
                child.kill(signalToSend);
            });
          } else {
            child.kill(signalToSend);
          }
          return;
        }
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, signalToSend);
            return;
          } catch (error) {
            if (!isRecord(error) || error.code !== "ESRCH") throw error;
          }
        }
        child.kill(signalToSend);
      } catch (error) {
        writeDiagnostic({
          type: "diagnostic",
          kind: "termination_error",
          message: errorFrom(error).message,
        });
        try {
          child.kill(signalToSend);
        } catch (fallbackError) {
          writeDiagnostic({
            type: "diagnostic",
            kind: "termination_error",
            message: errorFrom(fallbackError).message,
          });
        }
      }
    };

    const beginTermination = () => {
      if (active.closed || active.killStarted || !active.child) return;
      active.killStarted = true;
      const at = this.now();
      collector.terminationAt = at;
      closeGeneration(collector, at);
      terminate(active.child, "SIGTERM");
      active.killTimer = setTimeout(() => {
        if (!active.closed && active.child) terminate(active.child, "SIGKILL");
      }, this.killGraceMs);
      active.killTimer.unref?.();
    };

    active.stop = (reason) => {
      if (active.closed || active.terminationReason) return;
      active.terminationReason = reason;
      if (active.child) {
        beginTermination();
      } else {
        const at = this.now();
        collector.terminationAt = at;
        closeGeneration(collector, at);
      }
    };

    if (signal) {
      abortListener = () => active.stop("aborted");
      if (signal.aborted) active.stop("aborted");
      else signal.addEventListener("abort", abortListener, { once: true });
    }
    if (Number.isFinite(request.timeoutSec) && request.timeoutSec >= 0) {
      timeoutTimer = setTimeout(
        () => active.stop("timeout"),
        request.timeoutSec * 1000,
      );
      timeoutTimer.unref?.();
    }

    try {
      await mkdir(runDiagnosticsDir, { recursive: true, mode: 0o700 });
      rawEvents = createWriteStream(diagnosticPath, {
        encoding: "utf8",
        mode: 0o600,
      });
      diagnosticDetails = createWriteStream(diagnosticDetailsPath, {
        encoding: "utf8",
        mode: 0o600,
      });
      monitorStream(rawEvents);
      monitorStream(diagnosticDetails);
      collector.emit(this.now());

      try {
        const snapshotPath = path.resolve(
          request.record.cwd,
          request.record.snapshotPath,
        );
        const snapshot = await open(snapshotPath, "r");
        try {
          if (!(await snapshot.stat()).isFile())
            throw new Error("不是常规文件");
        } finally {
          await snapshot.close();
        }
      } catch (error) {
        setupErrorKind =
          run.kind === "resume" ? "resume_unavailable" : "configuration_error";
        throw new Error(
          `agent 系统提示词快照不是可读取的常规文件：${request.record.snapshotPath}：${errorFrom(error).message}`,
        );
      }

      if (!active.terminationReason) {
        const args = buildArguments(request);
        const invocation = this.resolveInvocation(args);
        setupErrorKind = "spawn_failed";
        const child = this.spawnProcess(invocation.command, invocation.args, {
          cwd: request.record.cwd,
          env: childEnvironment(),
          shell: false,
          detached: this.platform !== "win32",
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        active.child = child;
        if (active.terminationReason) beginTermination();

        outcome = await new Promise<ProcessOutcome>((resolve) => {
          let stdoutBuffer = "";
          let stdoutLine = 0;
          let resolved = false;
          let processError: Error | undefined;
          const stdoutDecoder = new StringDecoder("utf8");
          const stderrDecoder = new StringDecoder("utf8");
          const finish = (result: ProcessOutcome) => {
            if (resolved) return;
            resolved = true;
            resolve(result);
          };
          const processLine = (rawLine: string) => {
            stdoutLine++;
            const line = rawLine.endsWith("\r")
              ? rawLine.slice(0, -1)
              : rawLine;
            if (!line.trim()) return;
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch (error) {
              writeDiagnostic({
                type: "diagnostic",
                kind: "malformed_jsonl",
                line: stdoutLine,
                raw: line,
                message: errorFrom(error).message,
              });
              return;
            }
            if (!isRecord(parsed) || typeof parsed.type !== "string") {
              writeDiagnostic({
                type: "diagnostic",
                kind: "invalid_event",
                line: stdoutLine,
                raw: line,
              });
              return;
            }
            processEvent(collector, parsed, this.now());
          };
          const consumeStdout = (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            rawEvents?.write(buffer);
            const text = stdoutDecoder.write(buffer);
            let start = 0;
            let newline: number;
            while ((newline = text.indexOf("\n", start)) !== -1) {
              processLine(stdoutBuffer + text.slice(start, newline));
              stdoutBuffer = "";
              start = newline + 1;
            }
            stdoutBuffer += text.slice(start);
          };
          const consumeStderr = (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const text = stderrDecoder.write(buffer);
            stderr += text;
            if (text)
              writeDiagnostic({ type: "diagnostic", kind: "stderr", text });
          };
          const flushStreams = () => {
            const remaining = stdoutBuffer + stdoutDecoder.end();
            stdoutBuffer = "";
            if (remaining) processLine(remaining);
            const stderrRemaining = stderrDecoder.end();
            if (stderrRemaining) {
              stderr += stderrRemaining;
              writeDiagnostic({
                type: "diagnostic",
                kind: "stderr",
                text: stderrRemaining,
              });
            }
          };

          child.stdin?.on("error", (error) => {
            writeDiagnostic({
              type: "diagnostic",
              kind: "stdin_error",
              message: errorFrom(error).message,
            });
          });
          child.stdout?.on("data", consumeStdout);
          child.stderr?.on("data", consumeStderr);
          child.stdout?.on("error", (error) => {
            writeDiagnostic({
              type: "diagnostic",
              kind: "stdout_error",
              message: errorFrom(error).message,
            });
          });
          child.stderr?.on("error", (error) => {
            writeDiagnostic({
              type: "diagnostic",
              kind: "stderr_error",
              message: errorFrom(error).message,
            });
          });
          child.once("error", (error) => {
            const spawnError = errorFrom(error);
            processError = spawnError;
            writeDiagnostic({
              type: "diagnostic",
              kind: "process_error",
              message: spawnError.message,
            });
            // spawn 失败通常没有 pid，也不保证随后会触发 close。
            if (child.pid === undefined) {
              active.closed = true;
              flushStreams();
              finish({
                code: null,
                signal: null,
                spawnError,
                closedAt: this.now(),
              });
            }
          });
          child.once("close", (code, terminationSignal) => {
            active.closed = true;
            if (active.killTimer) clearTimeout(active.killTimer);
            flushStreams();
            closeGeneration(collector, this.now());
            finish({
              code,
              signal: terminationSignal,
              ...(processError ? { spawnError: processError } : {}),
              closedAt: this.now(),
            });
          });

          if (child.stdin) {
            try {
              child.stdin.end(request.prompt.trim(), "utf8");
            } catch (error) {
              writeDiagnostic({
                type: "diagnostic",
                kind: "stdin_error",
                message: errorFrom(error).message,
              });
              terminate(child, "SIGKILL");
            }
          } else {
            writeDiagnostic({
              type: "diagnostic",
              kind: "stdin_error",
              message: "Pi subprocess stdin is unavailable",
            });
            terminate(child, "SIGKILL");
          }
        });
      }
    } catch (error) {
      setupError = errorFrom(error);
      writeDiagnostic({
        type: "diagnostic",
        kind: "setup_error",
        message: setupError.message,
      });
    } finally {
      if (updateTimer) clearInterval(updateTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortListener && signal)
        signal.removeEventListener("abort", abortListener);
      if (active.killTimer) clearTimeout(active.killTimer);
      const streams = [rawEvents, diagnosticDetails].filter(
        (stream): stream is WriteStream => stream !== undefined,
      );
      await Promise.all(streams.map(closeWriteStream));
    }

    const finishedAt = outcome.closedAt ?? this.now();
    closeGeneration(collector, finishedAt);
    collector.emit(finishedAt);
    run.finishedAt = new Date(finishedAt).toISOString();
    const sessionFile = SessionManager.findById(
      request.record.cwd,
      request.record.id,
      request.record.sessionDir,
    );
    if (sessionFile) run.sessionFile = sessionFile;

    // 后续的错误或空响应不得抹掉最后一次有用的助手输出。
    if (collector.lastNonEmptyOutput) run.output = collector.lastNonEmptyOutput;
    const stopReason = collector.lastAssistant?.stopReason;
    let failure: { kind: FailureKind; message: string } | undefined;
    let aborted = false;
    if (active.terminationReason === "aborted") {
      aborted = true;
      failure = { kind: "aborted", message: "子代理已被中止" };
    } else if (active.terminationReason === "timeout") {
      failure = {
        kind: "timeout",
        message: `子代理在 ${request.timeoutSec} 秒后超时`,
      };
    } else if (outcome.spawnError) {
      failure = {
        kind: "spawn_failed",
        message: `启动 Pi 子进程失败：${outcome.spawnError.message}`,
      };
    } else if (setupError) {
      failure = {
        kind: setupErrorKind,
        message: `执行 Pi 子进程失败：${setupError.message}`,
      };
    } else if (collector.mismatchedModel) {
      failure = {
        kind: "model_mismatch",
        message: `模型不匹配：请求为 "${request.record.requestedModel}"，子进程报告为 "${collector.mismatchedModel}"`,
      };
    } else if (stopReason === "error") {
      failure = {
        kind: "provider_error",
        message: collector.lastAssistant?.errorMessage || "提供方返回了错误",
      };
    } else if (stopReason === "length") {
      failure = {
        kind: "output_limit",
        message:
          collector.lastAssistant?.errorMessage || "模型达到了输出 token 上限",
      };
    } else if (stopReason === "aborted" || collector.agentSettledAborted) {
      aborted = true;
      failure = {
        kind: "aborted",
        message: collector.lastAssistant?.errorMessage || "子代理运行已被中止",
      };
    } else if (stopReason === "deferred" || stopReason === "pending") {
      failure = {
        kind: "unknown_failure",
        message: `前台子代理以不受支持的 stopReason ${stopReason} 结束`,
      };
    } else if (outcome.signal) {
      failure = {
        kind: "unknown_failure",
        message: `Pi 子进程被信号 ${outcome.signal} 终止`,
      };
    } else if (
      outcome.code !== 0 &&
      !(outcome.code === null && active.terminationReason)
    ) {
      failure = {
        kind: "unknown_failure",
        message: `Pi 子进程以退出码 ${String(outcome.code)} 退出`,
      };
    }

    if (!failure && !sessionFile) {
      failure = {
        kind: "resume_unavailable",
        message: "Pi 子进程未创建持久化子会话文件",
      };
    }
    if (!failure && persistenceError) {
      failure = {
        kind: "unknown_failure",
        message: `持久化运行诊断失败：${persistenceError.message}`,
      };
    }
    if (failure) {
      run.status = aborted ? "aborted" : "failed";
      run.error = {
        kind: failure.kind,
        message: failure.message,
        ...(stderr ? { stderr } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(outcome.signal ? { signal: outcome.signal } : {}),
        diagnosticPath,
      };
    } else {
      run.status = "completed";
    }
    for (const activity of run.activities) {
      if (activity.status === "running") activity.status = "failed";
    }

    collector.emit(finishedAt);
    this.active.delete(run.agentId);
    done();
    return run;
  }
}
