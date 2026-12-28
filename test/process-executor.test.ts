import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Usage } from "@earendil-works/pi-ai";
import {
  REWIND_DISABLED_ENV,
  RUN_SERVICE_ENDPOINT_ENV,
  RUN_SERVICE_TOOL_NAME,
  RUN_SERVICE_TOKEN_ENV,
} from "../src/constants.ts";
import {
  PiProcessExecutor,
  type PiProcessExecutorOptions,
  type PiSpawnFunction,
} from "../src/process-executor.ts";
import type { AgentRecord, AgentRun, ExecutionRequest } from "../src/types.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

class Clock {
  value = 1_700_000_000_000;
  now = () => this.value;
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 4321;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  input = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk) => {
      this.input += chunk.toString();
    });
  }

  close(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

interface Fixture {
  record: AgentRecord;
  run: AgentRun;
  request: ExecutionRequest;
  writeSession: () => string;
}

function fixture(
  options: {
    kind?: "create" | "resume";
    id?: string;
    agentType?: string;
    tools?: string[];
    prompt?: string;
    extensions?: string[];
  } = {},
): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-executor-"));
  directories.push(root);
  const id = options.id ?? "agent-1";
  const snapshotPath = path.join(root, "snapshot.md");
  fs.writeFileSync(snapshotPath, "immutable system prompt", "utf8");
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const record: AgentRecord = {
    version: 1,
    id,
    ownerParentSessionId: "parent",
    label: "task",
    agentType: options.agentType ?? "coder",
    requestedModel: "provider/model",
    requestedThinking: "low",
    contextWindow: 1000,
    cwd: root,
    snapshotPath,
    recordPath: path.join(root, "record.json"),
    sessionDir,
    runCount: 1,
    createdAt: new Date().toISOString(),
    agentSnapshot: {
      name: "coder",
      description: "test agent",
      ...(options.tools ? { tools: options.tools } : {}),
      systemPrompt: "immutable system prompt",
      source: "built-in",
      filePath: "built-in",
    },
    runs: [],
  };
  const kind = options.kind ?? "create";
  const run: AgentRun = {
    agentId: id,
    runIndex: kind === "create" ? 1 : 2,
    kind,
    label: record.label,
    agentType: record.agentType,
    requestedModel: record.requestedModel,
    requestedThinking: record.requestedThinking,
    prompt: options.prompt ?? "test prompt",
    status: "queued",
    output: "",
    turns: 0,
    metrics: { executionMs: 0, generationMs: 0, outputTokens: 0 },
    activities: [],
  };
  const request: ExecutionRequest = {
    record,
    run,
    prompt: run.prompt,
    extensions: options.extensions ?? [],
    timeoutSec: 30,
    ...(kind === "resume"
      ? { forkFromSessionFile: path.join(root, "source.jsonl") }
      : {}),
  };
  return {
    record,
    run,
    request,
    writeSession: () => {
      const file = path.join(
        sessionDir,
        `2026-01-02T03-04-05-000Z_${id}.jsonl`,
      );
      fs.writeFileSync(
        file,
        `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-02T03:04:05.000Z", cwd: root })}\n`,
        "utf8",
      );
      return file;
    },
  };
}

function usage(
  values: Partial<Usage> &
    Pick<
      Usage,
      "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens"
    >,
): Usage {
  return {
    ...values,
    cost: {
      input: values.cost?.input ?? 0,
      output: values.cost?.output ?? 0,
      cacheRead: values.cost?.cacheRead ?? 0,
      cacheWrite: values.cost?.cacheWrite ?? 0,
      total: values.cost?.total ?? 0,
      ...(values.cost?.totalFromProvider !== undefined
        ? { totalFromProvider: values.cost.totalFromProvider }
        : {}),
    },
  };
}

function assistant(
  text: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "provider",
    model: "model",
    thinkingLevel: "low",
    usage: usage({
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
    }),
    stopReason: "stop",
    timestamp: 1,
    ...overrides,
  };
}

function line(event: unknown): string {
  return `${JSON.stringify(event)}\n`;
}

function complete(child: FakeChild, events: unknown[], code = 0): void {
  for (const event of events) child.stdout.write(line(event));
  child.close(code);
}

function harness(options: PiProcessExecutorOptions = {}) {
  const children: FakeChild[] = [];
  const calls: Array<{
    command: string;
    args: string[];
    options: Parameters<PiSpawnFunction>[2];
  }> = [];
  const terminations: Array<{
    child: FakeChild;
    signal: "SIGTERM" | "SIGKILL";
  }> = [];
  const spawn: PiSpawnFunction = (command, args, spawnOptions) => {
    calls.push({ command, args, options: spawnOptions });
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ReturnType<PiSpawnFunction>;
  };
  const executor = new PiProcessExecutor({
    spawn,
    resolveInvocation: (args) => ({ command: "current-pi", args }),
    platform: "linux",
    terminate: (child, signal) => {
      terminations.push({ child: child as unknown as FakeChild, signal });
    },
    ...options,
  });
  return { executor, children, calls, terminations };
}

function flagValue(args: string[], flag: string): string {
  const values = args.flatMap((arg, index) =>
    arg === flag && args[index + 1] !== undefined ? [args[index + 1]!] : [],
  );
  assert.equal(
    values.length,
    1,
    `Expected exactly one ${flag} value, got ${JSON.stringify(values)}`,
  );
  return values[0]!;
}

function extensionFlags(args: string[]): string[] {
  return args.flatMap((arg, index) =>
    arg === "-e" && args[index + 1] !== undefined ? [args[index + 1]!] : [],
  );
}

const EXPECTED_BUILTIN_EXTENSIONS = [
  "builtin:llama.cpp",
  "builtin:codemode",
  "builtin:tool-search",
  "builtin:mcp",
];
const EXPECTED_CALIBRATE_EXTENSION = fileURLToPath(
  new URL("../src/calibrate-extension.ts", import.meta.url),
);
const EXPECTED_RUN_SERVICE_EXTENSION = fileURLToPath(
  new URL("../src/run-service-extension.ts", import.meta.url),
);
const EXPECTED_EXCLUDED_TOOLS =
  "Agent,subagent,SubagentWorkflow,steer_subagent,send_subagent_message";

async function waitForSpawn(children: FakeChild[], count = 1): Promise<void> {
  const deadline = Date.now() + 2000;
  while (children.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(
    children.length >= count,
    `expected ${count} spawned subprocesses, got ${children.length}`,
  );
}

test("create uses the persistent snapshot and exact invocation, with prompt on stdin", async (t) => {
  const previousEndpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
  const previousToken = process.env[RUN_SERVICE_TOKEN_ENV];
  process.env[RUN_SERVICE_ENDPOINT_ENV] = "http://127.0.0.1:0";
  process.env[RUN_SERVICE_TOKEN_ENV] = "main-process-token";
  t.after(() => {
    if (previousEndpoint === undefined)
      delete process.env[RUN_SERVICE_ENDPOINT_ENV];
    else process.env[RUN_SERVICE_ENDPOINT_ENV] = previousEndpoint;
    if (previousToken === undefined) delete process.env[RUN_SERVICE_TOKEN_ENV];
    else process.env[RUN_SERVICE_TOKEN_ENV] = previousToken;
  });
  const current = fixture({
    tools: ["read", "grep"],
    prompt: "  @not-a-file\n-do-not-parse  ",
  });
  const { executor, children, calls } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  complete(child, [
    {
      type: "session",
      version: 3,
      id: current.record.id,
      cwd: current.record.cwd,
    },
    { type: "message_end", message: assistant("done") },
  ]);
  const sessionFile = current.writeSession();
  const run = await pending;

  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.equal(call.command, "current-pi");
  assert.equal(call.args[0], "--no-extensions");
  assert.equal(flagValue(call.args, "--mode"), "json");
  assert.equal(call.args.includes("-p"), true);
  assert.equal(
    flagValue(call.args, "--session-dir"),
    current.record.sessionDir,
  );
  assert.equal(flagValue(call.args, "--session-id"), current.record.id);
  assert.equal(flagValue(call.args, "--model"), "provider/model");
  assert.equal(flagValue(call.args, "--thinking"), "low");
  assert.equal(flagValue(call.args, "--tools"), "read,grep,run_service");
  assert.deepEqual(extensionFlags(call.args), [
    ...EXPECTED_BUILTIN_EXTENSIONS,
    EXPECTED_CALIBRATE_EXTENSION,
    EXPECTED_RUN_SERVICE_EXTENSION,
  ]);
  assert.equal(call.args.includes("--fork"), false);
  assert.equal(call.args.includes("--approve"), false);
  assert.equal(call.args.includes("--agent-dir"), false);
  assert.equal(call.args.includes(current.request.prompt), false);
  assert.equal(call.args.includes("--"), false);
  assert.equal(
    flagValue(call.args, "--append-system-prompt"),
    current.record.snapshotPath,
  );
  const excludedTools = flagValue(call.args, "--exclude-tools");
  assert.equal(excludedTools, EXPECTED_EXCLUDED_TOOLS);
  assert.doesNotMatch(excludedTools, /mcp__/);
  assert.equal(
    (call.options.env as NodeJS.ProcessEnv).PI_SHARP_AGENTS_SUBAGENT,
    "1",
  );
  assert.equal(
    (call.options.env as NodeJS.ProcessEnv)[REWIND_DISABLED_ENV],
    "1",
  );
  assert.equal(
    (call.options.env as NodeJS.ProcessEnv)[RUN_SERVICE_ENDPOINT_ENV],
    "http://127.0.0.1:0",
  );
  assert.equal(
    (call.options.env as NodeJS.ProcessEnv)[RUN_SERVICE_TOKEN_ENV],
    "main-process-token",
  );
  assert.deepEqual(call.options.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(call.options.detached, true);
  assert.equal(child.input, "@not-a-file\n-do-not-parse");
  assert.equal(run.status, "completed");
  assert.equal(run.output, "done");
  assert.equal(run.effectiveModel, "provider/model");
  assert.equal(run.effectiveThinking, "low");
  assert.equal(run.sessionFile, sessionFile);
  assert.equal(
    path.dirname(run.diagnosticPath!),
    path.join(current.record.sessionDir, "runs"),
  );
  assert.equal(executor.activeCount(), 0);
  assert.equal(
    fs.readFileSync(run.diagnosticPath!, "utf8").includes('"message_end"'),
    true,
  );
});

test("explicit extension whitelist entries follow built-ins and duplicates are removed", async () => {
  const localExtension = path.join(os.tmpdir(), "extension with space.ts");
  const current = fixture({
    extensions: [localExtension, "npm:@scope/pi-extension", localExtension],
  });
  const { executor, children, calls } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [{ type: "message_end", message: assistant("done") }]);
  current.writeSession();
  await pending;
  const args = calls[0]!.args;
  assert.deepEqual(extensionFlags(args), [
    ...EXPECTED_BUILTIN_EXTENSIONS,
    EXPECTED_CALIBRATE_EXTENSION,
    EXPECTED_RUN_SERVICE_EXTENSION,
    localExtension,
    "npm:@scope/pi-extension",
  ]);
  assert.equal(args[0], "--no-extensions");
  const excludedTools = flagValue(args, "--exclude-tools");
  assert.equal(excludedTools, EXPECTED_EXCLUDED_TOOLS);
  assert.doesNotMatch(excludedTools, /mcp__/);
});

test("built-in extensions are deduplicated when also listed in the whitelist", async () => {
  const current = fixture({
    extensions: [
      EXPECTED_CALIBRATE_EXTENSION,
      EXPECTED_RUN_SERVICE_EXTENSION,
      "npm:@scope/pi-extension",
    ],
  });
  const { executor, children, calls } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [{ type: "message_end", message: assistant("done") }]);
  await pending;
  const extensions = extensionFlags(calls[0]!.args);
  assert.deepEqual(extensions, [
    ...EXPECTED_BUILTIN_EXTENSIONS,
    EXPECTED_CALIBRATE_EXTENSION,
    EXPECTED_RUN_SERVICE_EXTENSION,
    "npm:@scope/pi-extension",
  ]);
  assert.equal(
    extensions.filter((entry) => entry === EXPECTED_CALIBRATE_EXTENSION).length,
    1,
  );
  assert.equal(
    extensions.filter((entry) => entry === EXPECTED_RUN_SERVICE_EXTENSION)
      .length,
    1,
  );
});

test("generalist leaves tool selection implicit while explicit tools are deduplicated with run_service", async (t) => {
  await t.test("generalist does not pass --tools", async () => {
    const current = fixture({ agentType: "generalist" });
    const { executor, children, calls } = harness();
    const pending = executor.execute(current.request, undefined);
    await waitForSpawn(children);
    complete(children[0]!, [
      { type: "message_end", message: assistant("done") },
    ]);
    current.writeSession();
    await pending;
    assert.equal(calls[0]!.args.includes("--tools"), false);
  });

  await t.test(
    "explicit tools are deduplicated and run_service is present once",
    async () => {
      const current = fixture({
        tools: ["read", RUN_SERVICE_TOOL_NAME, "read", "grep"],
      });
      const { executor, children, calls } = harness();
      const pending = executor.execute(current.request, undefined);
      await waitForSpawn(children);
      complete(children[0]!, [
        { type: "message_end", message: assistant("done") },
      ]);
      current.writeSession();
      await pending;
      assert.equal(
        flagValue(calls[0]!.args, "--tools"),
        "read,run_service,grep",
      );
    },
  );
});

test("a trusted project snapshot adds approve while keeping the extension allowlist", async () => {
  const current = fixture();
  current.record.projectTrusted = true;
  const { executor, children, calls } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [{ type: "message_end", message: assistant("done") }]);
  await pending;
  const args = calls[0]!.args;
  assert.equal(args.includes("--approve"), true);
  assert.equal(args.includes("--agent-dir"), false);
  assert.equal(args[0], "--no-extensions");
});

test("resume forks into a new session ID without passing the prompt as an argument", async () => {
  const current = fixture({
    kind: "resume",
    id: "agent-new",
    prompt: "  continue exactly  ",
  });
  const { executor, children, calls } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [
    { type: "message_end", message: assistant("new answer") },
  ]);
  current.writeSession();
  const run = await pending;
  const args = calls[0]!.args;

  assert.equal(flagValue(args, "--fork"), current.request.forkFromSessionFile);
  assert.equal(flagValue(args, "--session-id"), "agent-new");
  assert.equal(
    args.some((arg) => arg.includes("continue exactly")),
    false,
  );
  assert.equal(children[0]!.input, "continue exactly");
  assert.equal(run.kind, "resume");
  assert.equal(run.output, "new answer");
});

test("JSONL decoding is UTF-8 and LF-only, diagnostics retain bad input, and output is not truncated", async () => {
  const current = fixture();
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  const finalText = `雪🙂\u2028 authoritative ${"x".repeat(60 * 1024)}`;
  const events = [
    { type: "message_start", message: assistant("") },
    {
      type: "message_update",
      usage: usage({
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
      }),
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "stale draft",
      },
    },
    { type: "message_end", message: assistant(finalText) },
  ];
  const bytes = Buffer.from(`not-json\n${events.map(line).join("")}`, "utf8");
  for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
  child.stderr.write("warning only\n");
  current.writeSession();
  child.close();
  const run = await pending;

  assert.equal(run.status, "completed");
  assert.equal(run.output, finalText);
  assert.equal(Buffer.byteLength(run.output, "utf8") > 50 * 1024, true);
  assert.equal(
    fs.readFileSync(run.diagnosticPath!, "utf8"),
    bytes.toString("utf8"),
  );
  const details = fs
    .readFileSync(
      path.join(current.record.sessionDir, "runs", "run-1.diagnostics.jsonl"),
      "utf8",
    )
    .trim()
    .split("\n")
    .map((entry) => JSON.parse(entry) as { kind: string });
  assert.equal(
    details.some((entry) => entry.kind === "malformed_jsonl"),
    true,
  );
  assert.equal(
    details.some((entry) => entry.kind === "stderr"),
    true,
  );
});

test("authoritative messages produce per-run usage, generation timing, latest snapshots and tool activity", async () => {
  const current = fixture();
  const clock = new Clock();
  const updates: string[] = [];
  current.request.onUpdate = (run) => updates.push(run.output);
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  const firstUsage = usage({
    input: 100,
    output: 20,
    cacheRead: 50,
    cacheWrite: 50,
    totalTokens: 400,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
  });
  const secondUsage = usage({
    input: 100,
    output: 30,
    cacheRead: 0,
    cacheWrite: 100,
    totalTokens: 500,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 5 },
  });

  clock.value += 100;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 100;
  child.stdout.write(
    line({
      type: "message_update",
      usage: firstUsage,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "live first",
      },
    }),
  );
  assert.equal(updates.at(-1), "live first");
  assert.equal(current.run.metrics.generationMs, 100);
  assert.equal(current.run.metrics.tokensPerSecond, undefined);
  clock.value += 400;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("first", { usage: firstUsage }),
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 50);
  child.stdout.write(
    line({
      type: "turn_end",
      message: assistant("first", { usage: firstUsage }),
      toolResults: [],
    }),
  );
  child.stdout.write(
    line({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "a" },
    }),
  );
  child.stdout.write(
    line({
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "a" },
      partialResult: { content: [{ type: "text", text: "partial" }] },
    }),
  );
  child.stdout.write(
    line({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "complete" }] },
      isError: false,
    }),
  );
  clock.value += 1000;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 200;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "live second",
      },
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 50);
  clock.value += 300;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("second", { usage: secondUsage }),
    }),
  );
  child.stdout.write(
    line({
      type: "turn_end",
      message: assistant("second", { usage: secondUsage }),
      toolResults: [],
    }),
  );
  child.stdout.write(
    line({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: { estimatedTokensAfter: 200 },
    }),
  );
  clock.value += 1000;
  current.writeSession();
  child.close();
  const run = await pending;

  assert.equal(run.output, "second");
  assert.equal(run.turns, 2);
  assert.equal(run.usage?.input, 200);
  assert.equal(run.usage?.output, 50);
  assert.equal(run.usage?.cacheRead, 50);
  assert.equal(run.usage?.cacheWrite, 150);
  assert.equal(run.usage?.totalTokens, 900);
  assert.equal(run.usage?.cost.total, 15);
  assert.equal(run.metrics.executionMs, 3100);
  assert.equal(run.metrics.generationMs, 1000);
  assert.equal(run.metrics.outputTokens, 50);
  assert.ok(Math.abs(run.metrics.tokensPerSecond! - 50_000 / 700) < 1e-9);
  assert.equal(run.metrics.promptTokens, 200);
  assert.equal(run.metrics.cacheRead, 0);
  assert.equal(run.metrics.cachePercent, 0);
  assert.equal(run.metrics.contextTokens, 200);
  assert.equal(run.metrics.contextWindow, 1000);
  assert.equal(run.metrics.contextPercent, 20);
  assert.deepEqual(run.activities, [
    {
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "a" },
      status: "completed",
      output: "complete",
    },
  ]);
});

test("a missing context window leaves only the context token snapshot available", async () => {
  const current = fixture();
  delete current.record.contextWindow;
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [
    {
      type: "message_end",
      message: assistant("done", {
        usage: usage({
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 3,
          totalTokens: 20,
        }),
      }),
    },
  ]);
  const run = await pending;
  assert.equal(run.metrics.contextTokens, 20);
  assert.equal(run.metrics.contextWindow, undefined);
  assert.equal(run.metrics.contextPercent, undefined);
});

test("context keeps the last valid response and estimates trailing tool results", async () => {
  const current = fixture();
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  const validUsage = usage({
    input: 60,
    output: 20,
    cacheRead: 15,
    cacheWrite: 5,
    totalTokens: 100,
  });
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("useful answer", { usage: validUsage }),
    }),
  );
  child.stdout.write(
    line({
      type: "message_end",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "x".repeat(40) }],
        isError: false,
        timestamp: 2,
      },
    }),
  );
  assert.equal(current.run.metrics.contextTokens, 110);
  assert.equal(current.run.metrics.contextPercent, 11);

  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("", {
        stopReason: "error",
        errorMessage: "provider failed",
        usage: usage({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;

  assert.equal(run.status, "failed");
  assert.equal(run.output, "useful answer");
  assert.equal(run.metrics.contextTokens, 110);
  assert.equal(run.metrics.contextWindow, 1000);
  assert.equal(run.metrics.contextPercent, 11);
});

test("compaction without an estimate marks context unknown until the next valid response", async () => {
  const current = fixture();
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("done", {
        usage: usage({
          input: 60,
          output: 20,
          cacheRead: 15,
          cacheWrite: 5,
          totalTokens: 100,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.contextTokens, 100);
  child.stdout.write(
    line({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: {},
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;

  assert.equal(run.metrics.contextTokens, undefined);
  assert.equal(run.metrics.contextWindow, 1000);
  assert.equal(run.metrics.contextPercent, undefined);
});

for (const scenario of [
  { stopReason: "error", kind: "provider_error", status: "failed" },
  { stopReason: "length", kind: "output_limit", status: "failed" },
  { stopReason: "aborted", kind: "aborted", status: "aborted" },
] as const) {
  test(`stopReason ${scenario.stopReason} determines the run outcome even with exit code zero`, async () => {
    const current = fixture();
    const { executor, children } = harness();
    const pending = executor.execute(current.request, undefined);
    await waitForSpawn(children);
    children[0]!.stderr.write("provider diagnostics");
    complete(children[0]!, [
      {
        type: "message_end",
        message: assistant("partial answer", {
          stopReason: scenario.stopReason,
          errorMessage: "model stopped",
        }),
      },
    ]);
    const run = await pending;
    assert.equal(run.status, scenario.status);
    assert.equal(run.error?.kind, scenario.kind);
    assert.equal(run.error?.message, "model stopped");
    assert.equal(run.error?.stopReason, scenario.stopReason);
    assert.equal(run.error?.stderr, "provider diagnostics");
    assert.equal(run.output, "partial answer");
  });
}

test("strict model identity mismatches and nonzero exits are failures", async (t) => {
  await t.test("model mismatch", async () => {
    const current = fixture();
    const { executor, children } = harness();
    const pending = executor.execute(current.request, undefined);
    await waitForSpawn(children);
    complete(children[0]!, [
      {
        type: "message_end",
        message: assistant("wrong", { provider: "other", model: "model" }),
      },
    ]);
    const run = await pending;
    assert.equal(run.status, "failed");
    assert.equal(run.error?.kind, "model_mismatch");
    assert.equal(run.effectiveModel, "other/model");
  });

  await t.test("exit code and stderr", async () => {
    const current = fixture();
    const { executor, children } = harness();
    const pending = executor.execute(current.request, undefined);
    await waitForSpawn(children);
    children[0]!.stderr.write("cannot start provider");
    children[0]!.close(17);
    const run = await pending;
    assert.equal(run.status, "failed");
    assert.equal(run.error?.kind, "unknown_failure");
    assert.match(run.error?.message ?? "", /17/);
    assert.equal(run.error?.stderr, "cannot start provider");
  });
});

test("spawn errors and unreadable snapshots return structured failures without hiding the diagnostic path", async (t) => {
  await t.test("spawn error", async () => {
    const current = fixture();
    const { executor, children } = harness();
    const pending = executor.execute(current.request, undefined);
    await waitForSpawn(children);
    const child = children[0]!;
    child.pid = undefined;
    child.emit("error", new Error("ENOENT"));
    const run = await pending;
    assert.equal(run.status, "failed");
    assert.equal(run.error?.kind, "spawn_failed");
    assert.match(run.error?.message ?? "", /ENOENT/);
    assert.equal(run.error?.diagnosticPath, run.diagnosticPath);
    assert.equal(executor.activeCount(), 0);
  });

  for (const kind of ["create", "resume"] as const) {
    await t.test(`missing ${kind} snapshot`, async () => {
      const current = fixture({ kind });
      fs.unlinkSync(current.record.snapshotPath);
      const { executor, calls } = harness();
      const run = await executor.execute(current.request, undefined);
      assert.equal(calls.length, 0);
      assert.equal(run.status, "failed");
      assert.equal(
        run.error?.kind,
        kind === "resume" ? "resume_unavailable" : "configuration_error",
      );
      assert.equal(fs.existsSync(run.diagnosticPath!), true);
    });
  }
});

test("a text response without a persistent session cannot report resumable success", async () => {
  const current = fixture();
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  complete(children[0]!, [
    { type: "message_end", message: assistant("unpersisted answer") },
  ]);
  const run = await pending;
  assert.equal(run.status, "failed");
  assert.equal(run.error?.kind, "resume_unavailable");
  assert.equal(run.output, "unpersisted answer");
});

test("cancel waits for process close, preserves partial output and escalates a stuck process tree", async () => {
  const current = fixture();
  const clock = new Clock();
  const signals: string[] = [];
  const { executor, children } = harness({
    now: clock.now,
    killGraceMs: 5,
    terminate: (child, signal) => {
      signals.push(signal);
      const fake = child as unknown as FakeChild;
      if (signal === "SIGTERM") return;
      fake.close(null, "SIGKILL");
    },
  });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  clock.value += 100;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 100;
  child.stdout.write(
    line({
      type: "message_update",
      usage: usage({
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
      }),
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "partial",
      },
    }),
  );
  assert.equal(executor.activeCount(), 1);
  const cancelled = executor.cancel(current.record.id);
  const run = await cancelled.then(() => pending);
  assert.equal(run.status, "aborted");
  assert.equal(run.error?.kind, "aborted");
  assert.equal(run.output, "partial");
  assert.equal(run.metrics.generationMs, 100);
  assert.equal(run.metrics.tokensPerSecond, undefined);
  assert.equal(run.metrics.outputTokens, 2);
  assert.equal(executor.activeCount(), 0);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
});

test("timeout uses the failure kind timeout and cancelAll terminates every owned process", async (t) => {
  await t.test("timeout", async () => {
    const current = fixture();
    current.request.timeoutSec = 0.01;
    const sessionFile = current.writeSession();
    const signals: string[] = [];
    const { executor, children } = harness({
      killGraceMs: 50,
      terminate: (child, signal) => {
        signals.push(signal);
        (child as unknown as FakeChild).close(143, null);
      },
    });
    const run = await executor.execute(current.request, undefined);
    // 超时会结束本次运行：持久化的子会话保留下来供之后的显式 resume 使用，
    // 扩展绝不会自行 spawn 重试。
    assert.equal(children.length, 1);
    assert.equal(run.status, "failed");
    assert.equal(run.error?.kind, "timeout");
    assert.equal(run.error?.message, "子代理在 0.01 秒后超时");
    assert.equal(run.sessionFile, sessionFile);
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.equal(executor.activeCount(), 0);
    assert.equal(children.length, 1);
  });

  await t.test("cancelAll", async () => {
    const first = fixture({ id: "agent-one" });
    const second = fixture({ id: "agent-two" });
    const { executor, children } = harness({
      terminate: (child) =>
        (child as unknown as FakeChild).close(null, "SIGTERM"),
    });
    const firstRun = executor.execute(first.request, undefined);
    const secondRun = executor.execute(second.request, undefined);
    await waitForSpawn(children, 2);
    assert.equal(executor.activeCount(), 2);
    await executor.cancelAll();
    const runs = await Promise.all([firstRun, secondRun]);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["aborted", "aborted"],
    );
    assert.equal(executor.activeCount(), 0);
  });
});

test("an external abort signal terminates only the associated process", async () => {
  const current = fixture();
  const controller = new AbortController();
  const { executor, children } = harness({
    terminate: (child) =>
      (child as unknown as FakeChild).close(null, "SIGTERM"),
  });
  const pending = executor.execute(current.request, controller.signal);
  await waitForSpawn(children);
  controller.abort();
  const run = await pending;
  assert.equal(run.status, "aborted");
  assert.equal(run.error?.kind, "aborted");
  assert.equal(executor.activeCount(), 0);
});

test("executor timers are unref'd so they cannot keep the process alive", async (t) => {
  const unrefed = new WeakSet<object>();
  const track = (timer: NodeJS.Timeout) => {
    const originalUnref = timer.unref.bind(timer);
    timer.unref = () => {
      unrefed.add(timer);
      return originalUnref();
    };
    return timer;
  };
  const realSetInterval = globalThis.setInterval;
  const realSetTimeout = globalThis.setTimeout;
  const intervals = t.mock.method(globalThis, "setInterval", ((
    handler: () => void,
    ms?: number,
  ) => track(realSetInterval(handler, ms))) as typeof setInterval);
  const timeouts = t.mock.method(globalThis, "setTimeout", ((
    handler: () => void,
    ms?: number,
  ) => track(realSetTimeout(handler, ms))) as typeof setTimeout);
  const current = fixture();
  const { executor, children } = harness({
    killGraceMs: 5,
    terminate: (child, signal) => {
      const fake = child as unknown as FakeChild;
      if (signal === "SIGTERM") return;
      fake.close(null, "SIGKILL");
    },
  });
  const pending = executor.execute(current.request, undefined);
  // 这里避免用 setTimeout，让记录到的每次超时都来自 executor。
  while (children.length === 0)
    await new Promise((resolve) => setImmediate(resolve));
  const cancelled = executor.cancel(current.record.id);
  const run = await cancelled.then(() => pending);
  assert.equal(run.status, "aborted");

  assert.equal(intervals.mock.callCount(), 1);
  const updateTimer = intervals.mock.calls[0]
    ?.result as unknown as NodeJS.Timeout;
  assert.equal(unrefed.has(updateTimer), true);
  const createdTimeouts = timeouts.mock.calls.map((call) => ({
    ms: call.arguments[1] as number | undefined,
    timer: call.result as unknown as NodeJS.Timeout,
  }));
  const timeoutTimer = createdTimeouts.find((entry) => entry.ms === 30_000);
  const killTimer = createdTimeouts.find((entry) => entry.ms === 5);
  assert.ok(timeoutTimer, "expected a timeout timer");
  assert.ok(killTimer, "expected a kill grace timer");
  assert.equal(unrefed.has(timeoutTimer.timer), true);
  assert.equal(unrefed.has(killTimer.timer), true);
});

test("an already aborted signal does not spawn a process", async () => {
  const current = fixture();
  const controller = new AbortController();
  controller.abort();
  const { executor, calls } = harness();
  const run = await executor.execute(current.request, controller.signal);
  assert.equal(run.status, "aborted");
  assert.equal(run.error?.kind, "aborted");
  assert.equal(calls.length, 0);
  assert.equal(executor.activeCount(), 0);
});

test("authoritative durationMs controls generationMs but does not drive tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 10_000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("answer", {
        durationMs: 250,
        usage: usage({
          input: 1,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 6,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.metrics.generationMs, 250);
  assert.equal(run.metrics.tokensPerSecond, undefined);
  assert.equal(run.metrics.executionMs, 10_000);
});

test("tokensPerSecond excludes TTFT and tool gaps, ignores streaming usage and updates only on completion", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 3000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    }),
  );
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "thinking",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "answer",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("answer", {
        usage: usage({
          input: 1,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 41,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 10);
  assert.equal(current.run.metrics.generationMs, 8000);

  clock.value += 30_000;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 5000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "tool input",
      },
    }),
  );
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      usage: usage({
        input: 1,
        output: 999,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1000,
      }),
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: " more",
      },
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 10);
  clock.value += 11_000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("second", {
        stopReason: "toolUse",
        usage: usage({
          input: 1,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 61,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "completed");
  assert.equal(run.metrics.tokensPerSecond, 6.25);
  assert.equal(run.metrics.generationMs, 25_000);
});

test("tokensPerSecond starts only on a non-empty toolcall_delta", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 0,
        delta: "",
      },
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, undefined);
  clock.value += 500;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 0,
        delta: "{}",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("tool", {
        stopReason: "toolUse",
        usage: usage({
          input: 1,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 11,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.metrics.tokensPerSecond, 5);
});

test("cancel excludes an unfinished decode window from tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({
    now: clock.now,
    terminate: (child) => (child as unknown as FakeChild).close(0),
  });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "base",
      },
    }),
  );
  clock.value += 4000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("base", {
        usage: usage({
          input: 1,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 41,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 10);

  clock.value += 100;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "partial",
      },
    }),
  );
  clock.value += 10_000;
  child.stdout.write(
    line({
      type: "message_update",
      usage: usage({
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1,
      }),
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: " more",
      },
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 10);

  await executor.cancel(current.record.id);
  const run = await pending;
  assert.equal(run.status, "aborted");
  assert.equal(run.metrics.tokensPerSecond, 10);
  assert.equal(run.metrics.generationMs, 16_000);
});

test("a late message_end during termination neither re-adds generationMs nor changes tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({
    now: clock.now,
    terminate: (child, signal) => {
      if (signal !== "SIGTERM") return;
      // PassThrough 同步发出数据，此时 beginTermination 已关闭窗口。
      (child as unknown as FakeChild).stdout.write(
        line({
          type: "message_end",
          message: assistant("late", {
            stopReason: "stop",
            durationMs: 50_000,
            usage: usage({
              input: 1,
              output: 500,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 501,
            }),
          }),
        }),
      );
      (child as unknown as FakeChild).close(0);
    },
  });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "base",
      },
    }),
  );
  clock.value += 4000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("base", {
        usage: usage({
          input: 1,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 41,
        }),
      }),
    }),
  );
  clock.value += 100;
  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "partial",
      },
    }),
  );
  clock.value += 3000;

  await executor.cancel(current.record.id);
  const run = await pending;
  assert.equal(run.status, "aborted");
  assert.equal(run.metrics.generationMs, 9000);
  assert.equal(run.metrics.tokensPerSecond, 10);
});

test("a duplicate message_end does not add generationMs or alter tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "base",
      },
    }),
  );
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("base", {
        usage: usage({
          input: 1,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 21,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.generationMs, 2000);
  assert.equal(current.run.metrics.tokensPerSecond, 20);

  clock.value += 5000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("duplicate", {
        durationMs: 60_000,
        usage: usage({
          input: 1,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 501,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.metrics.generationMs, 2000);
  assert.equal(run.metrics.tokensPerSecond, 20);
});

test("invalid speed samples preserve the last valid tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  const emitDelta = (delta: string, type = "text_delta") => {
    child.stdout.write(
      line({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex: 0, delta },
      }),
    );
  };
  const emitEnd = (overrides: Record<string, unknown> = {}) => {
    child.stdout.write(
      line({
        type: "message_end",
        message: assistant("round", {
          usage: usage({
            input: 1,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 21,
          }),
          ...overrides,
        }),
      }),
    );
  };
  const emitInvalidSamples = () => {
    // 解码时长为零：delta 与 message_end 共用同一时间戳。
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 1000;
    emitDelta("x");
    emitEnd();

    // 不完整的 usage 会被 normalizeUsage 拒绝。
    clock.value += 100;
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 500;
    emitDelta("x");
    clock.value += 1000;
    emitEnd({ usage: { input: 1, output: 50 } });

    // 即使输出用量很大，被中止与错误的响应也不计入。
    for (const stopReason of ["aborted", "error"]) {
      clock.value += 100;
      child.stdout.write(
        line({ type: "message_start", message: assistant("") }),
      );
      clock.value += 500;
      emitDelta("x");
      clock.value += 1000;
      emitEnd({
        stopReason,
        usage: usage({
          input: 1,
          output: 500,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 501,
        }),
      });
    }

    // 新的 message_start 必须丢弃上一条消息的解码起点。
    clock.value += 100;
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 500;
    emitDelta("draft");
    clock.value += 1000;
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 1000;
    emitEnd();

    // 空 delta 与非 delta 更新不会启动解码计时。
    clock.value += 100;
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 500;
    emitDelta("");
    clock.value += 500;
    child.stdout.write(
      line({
        type: "message_update",
        assistantMessageEvent: { type: "text_start", contentIndex: 0 },
      }),
    );
    clock.value += 500;
    emitEnd();
  };

  emitInvalidSamples();
  assert.equal(current.run.metrics.tokensPerSecond, undefined);

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  emitDelta("baseline");
  clock.value += 2000;
  emitEnd({
    usage: usage({
      input: 1,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 11,
    }),
  });
  assert.equal(current.run.metrics.tokensPerSecond, 5);

  emitInvalidSamples();
  assert.equal(current.run.metrics.tokensPerSecond, 5);
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "completed");
  assert.equal(run.metrics.tokensPerSecond, 5);
});

test("a direct message_update without message_start starts decoding at its first non-empty delta", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  clock.value += 3000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "first token",
      },
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, undefined);
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("answer", {
        usage: usage({
          input: 1,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 41,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "completed");
  assert.equal(run.metrics.tokensPerSecond, 20);
  assert.equal(run.metrics.generationMs, 2000);
});

test("a fallback message_update after a prior decode window does not reuse its decode start", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "draft",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("aborted draft", {
        stopReason: "aborted",
        usage: usage({
          input: 1,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 51,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, undefined);

  // message_end 关闭上一条活动消息，因此下一次直接更新走回退分支。
  clock.value += 5000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "fresh start",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("fresh", {
        usage: usage({
          input: 1,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 11,
        }),
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "completed");
  assert.equal(run.metrics.tokensPerSecond, 5);
});

test("clock rewind and zero-output samples are skipped without corrupting tokensPerSecond", async () => {
  const current = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  const emitInvalidRounds = () => {
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 1000;
    child.stdout.write(
      line({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "x",
        },
      }),
    );
    clock.value -= 1500;
    child.stdout.write(
      line({
        type: "message_end",
        message: assistant("rewound", {
          usage: usage({
            input: 1,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 21,
          }),
        }),
      }),
    );

    clock.value += 10_000;
    child.stdout.write(line({ type: "message_start", message: assistant("") }));
    clock.value += 1000;
    child.stdout.write(
      line({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "y",
        },
      }),
    );
    clock.value += 1000;
    child.stdout.write(
      line({
        type: "message_end",
        message: assistant("zero", {
          usage: usage({
            input: 1,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1,
          }),
        }),
      }),
    );
  };

  emitInvalidRounds();
  assert.equal(current.run.metrics.tokensPerSecond, undefined);

  child.stdout.write(line({ type: "message_start", message: assistant("") }));
  clock.value += 1000;
  child.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "base",
      },
    }),
  );
  clock.value += 2000;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("base", {
        usage: usage({
          input: 1,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 11,
        }),
      }),
    }),
  );
  assert.equal(current.run.metrics.tokensPerSecond, 5);

  emitInvalidRounds();
  assert.equal(current.run.metrics.tokensPerSecond, 5);
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "completed");
  assert.ok(Number.isFinite(run.metrics.tokensPerSecond));
  assert.equal(run.metrics.tokensPerSecond, 5);
});

test("a reused executor computes each run's tokensPerSecond from fresh samples", async () => {
  const first = fixture();
  const clock = new Clock();
  const { executor, children } = harness({ now: clock.now });
  const firstPending = executor.execute(first.request, undefined);
  await waitForSpawn(children);
  const firstChild = children[0]!;
  firstChild.stdout.write(
    line({ type: "message_start", message: assistant("") }),
  );
  clock.value += 1000;
  firstChild.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "first",
      },
    }),
  );
  clock.value += 1000;
  firstChild.stdout.write(
    line({
      type: "message_end",
      message: assistant("first", {
        usage: usage({
          input: 1,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 21,
        }),
      }),
    }),
  );
  first.writeSession();
  firstChild.close();
  const firstRun = await firstPending;
  assert.equal(firstRun.status, "completed");
  assert.equal(firstRun.metrics.tokensPerSecond, 20);

  const second = fixture();
  const secondPending = executor.execute(second.request, undefined);
  await waitForSpawn(children, 2);
  const secondChild = children[1]!;
  assert.equal(second.run.metrics.tokensPerSecond, undefined);
  secondChild.stdout.write(
    line({ type: "message_start", message: assistant("") }),
  );
  clock.value += 5000;
  secondChild.stdout.write(
    line({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "second",
      },
    }),
  );
  assert.equal(second.run.metrics.tokensPerSecond, undefined);
  clock.value += 1000;
  secondChild.stdout.write(
    line({
      type: "message_end",
      message: assistant("second", {
        usage: usage({
          input: 1,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 11,
        }),
      }),
    }),
  );
  second.writeSession();
  secondChild.close();
  const secondRun = await secondPending;
  assert.equal(secondRun.status, "completed");
  assert.equal(secondRun.metrics.tokensPerSecond, 10);
  assert.equal(executor.activeCount(), 0);
});

test("deferred responses fail without inventing effective thinking or erasing earlier output", async () => {
  const current = fixture();
  const { executor, children } = harness();
  const pending = executor.execute(current.request, undefined);
  await waitForSpawn(children);
  const child = children[0]!;
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("useful partial output", { thinkingLevel: undefined }),
    }),
  );
  child.stdout.write(line({ type: "thinking_level_changed", level: "high" }));
  child.stdout.write(
    line({
      type: "message_end",
      message: assistant("", {
        stopReason: "deferred",
        thinkingLevel: undefined,
      }),
    }),
  );
  current.writeSession();
  child.close();
  const run = await pending;
  assert.equal(run.status, "failed");
  assert.equal(run.error?.kind, "unknown_failure");
  assert.equal(run.effectiveThinking, undefined);
  assert.equal(run.output, "useful partial output");
});

test("synchronous spawn throws use spawn_failed", async () => {
  const current = fixture();
  const { executor } = harness({
    spawn: () => {
      throw new Error("synchronous spawn failure");
    },
  });
  const run = await executor.execute(current.request, undefined);
  assert.equal(run.status, "failed");
  assert.equal(run.error?.kind, "spawn_failed");
  assert.match(run.error?.message ?? "", /synchronous spawn failure/);
  assert.equal(executor.activeCount(), 0);
});
