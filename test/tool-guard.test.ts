import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import type { Tool } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type {
  ContextEvent,
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  AgentToolGuard,
  type AgentContextCorrectionResult,
} from "../src/tool-guard.ts";
import { AgentParams, prepareAgentArguments } from "../src/tool.ts";
import sharpAgents from "../src/index.ts";

const VALIDATION_TOOL: Tool = {
  name: "Agent",
  description: "",
  parameters: AgentParams,
};

const MISSING_CREATE_ARGS = {
  subagent_arr: [
    {
      mode: "create",
      label: "investigate auth",
      prompt: "secret prompt API_KEY=sk-test-secret",
      resume: "",
    },
  ],
};

const MISSING_RESUME_ARGS = {
  subagent_arr: [
    { mode: "resume", label: "continue", prompt: "continue the task" },
  ],
};

function schemaErrorFor(rawArgs: unknown): string {
  const prepared = prepareAgentArguments(rawArgs);
  try {
    validateToolArguments(VALIDATION_TOOL, {
      type: "toolCall",
      id: "probe-call",
      name: "Agent",
      arguments: prepared as never,
    });
  } catch (error) {
    assert.ok(error instanceof Error);
    return error.message;
  }
  assert.fail("expected schema validation to fail");
}

function startCall(
  guard: AgentToolGuard,
  id: string,
  args: unknown,
  toolName = "Agent",
): void {
  guard.handleToolExecutionStart({
    type: "tool_execution_start",
    toolCallId: id,
    toolName,
    args,
  });
}

function endSchemaFailure(
  guard: AgentToolGuard,
  id: string,
  errorText: string,
  toolName = "Agent",
): void {
  guard.handleToolExecutionEnd({
    type: "tool_execution_end",
    toolCallId: id,
    toolName,
    result: { content: [{ type: "text", text: errorText }], details: {} },
    isError: true,
  });
}

function endToolError(
  guard: AgentToolGuard,
  id: string,
  text: string,
  toolName = "Agent",
): void {
  guard.handleToolExecutionEnd({
    type: "tool_execution_end",
    toolCallId: id,
    toolName,
    result: { content: [{ type: "text", text }], details: {} },
    isError: true,
  });
}

function endSuccess(
  guard: AgentToolGuard,
  id: string,
  toolName = "Agent",
): void {
  guard.handleToolExecutionEnd({
    type: "tool_execution_end",
    toolCallId: id,
    toolName,
    result: { content: [{ type: "text", text: "ok" }], details: {} },
    isError: false,
    durationMs: 5,
  });
}

function contextMessages(): ContextEvent["messages"] {
  return [
    { role: "user", content: "original user message", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "original assistant message" }],
      timestamp: 2,
    } as never,
  ];
}

function appendedCorrectionText(
  result: AgentContextCorrectionResult | undefined,
): string | undefined {
  const message = result?.messages?.at(-1);
  if (!message || message.role !== "user") return undefined;
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter(
      (part): part is { type: "text"; text: string } => part.type === "text",
    )
    .map((part) => part.text)
    .join("\n");
}

function assertNoSensitiveData(value: unknown): void {
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /sk-test-secret/);
  assert.doesNotMatch(text, /secret prompt/);
}

test("first Agent schema failure is recorded without injecting a correction", () => {
  const guard = new AgentToolGuard();
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  startCall(guard, "call-1", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "call-1", errorText);

  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 1);
  assert.equal(diagnostics.identicalResend, 0);
  assert.equal(diagnostics.correctionsInjected, 0);
  assert.equal(diagnostics.lastFailure?.mode, "create");
  assert.deepEqual(diagnostics.lastFailure?.missingFields, [
    "agent_type",
    "model",
    "thinking",
  ]);
  assert.equal(diagnostics.lastFailure?.repeats, 1);
  assert.equal(diagnostics.lastFailure?.signature.length, 12);
  assertNoSensitiveData(diagnostics);
});

test("second identical schema failure appends exactly one correction and preserves original messages", () => {
  const guard = new AgentToolGuard();
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  for (const id of ["call-1", "call-2"]) {
    startCall(guard, id, MISSING_CREATE_ARGS);
    endSchemaFailure(guard, id, errorText);
  }
  const messages = contextMessages();
  const snapshot = structuredClone(messages);
  const result = guard.handleContext({ type: "context", messages });

  assert.ok(result);
  assert.notEqual(result.messages, messages);
  assert.equal(result.messages.length, messages.length + 1);
  assert.deepEqual(result.messages.slice(0, messages.length), messages);
  assert.deepEqual(messages, snapshot, "original messages must not be mutated");
  assert.equal(result.messages[0], messages[0]);

  const text = appendedCorrectionText(result);
  assert.ok(text);
  assert.match(text, /schema 校验/);
  assert.match(text, /已连续 2 次以相同参数失败/);
  assert.match(text, /没有执行任何操作，也没有启动任务/);
  assert.match(text, /Received arguments/);
  assert.match(text, /不要原样重发相同参数/);
  assert.match(text, /当前模式：create/);
  assert.match(text, /缺少的必填字段：agent_type, model, thinking/);
  assert.match(text, /最简 create 形状（6 个字段全部必填；省略 resume）/);
  assert.match(text, /"mode":"create"/);
  assert.match(text, /"agent_type":"<当前启用的确切 agent_type>"/);
  assert.match(text, /"model":"<当前目录中的确切 provider\/modelId>"/);
  const createShape = text.slice(text.indexOf("最简 create 形状"));
  const fieldOrder = [
    '"mode":"create"',
    '"label"',
    '"agent_type"',
    '"model"',
    '"thinking"',
    '"prompt"',
  ].map((field) => createShape.indexOf(field));
  assert.ok(
    fieldOrder.every(
      (position, index) =>
        position >= 0 && (index === 0 || position > fieldOrder[index - 1]!),
    ),
    `unexpected create shape field order: ${createShape}`,
  );
  assert.doesNotMatch(text, /sk-test-secret/);
  assert.doesNotMatch(text, /secret prompt/);

  assert.equal(
    guard.handleContext({ type: "context", messages }),
    undefined,
    "correction must only be injected once",
  );
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 2);
  assert.equal(diagnostics.identicalResend, 1);
  assert.equal(diagnostics.correctionsInjected, 1);
  assertNoSensitiveData(diagnostics);
});

test("third identical schema failure does not append another correction", () => {
  const guard = new AgentToolGuard();
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  for (const id of ["call-1", "call-2", "call-3"]) {
    startCall(guard, id, MISSING_CREATE_ARGS);
    endSchemaFailure(guard, id, errorText);
  }
  const first = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  const firstText = appendedCorrectionText(first);
  assert.ok(firstText);
  assert.match(firstText, /已连续 3 次以相同参数失败/);
  assert.doesNotMatch(firstText, /twice/);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );

  startCall(guard, "call-4", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "call-4", errorText);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );

  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 4);
  assert.equal(diagnostics.identicalResend, 3);
  assert.equal(diagnostics.correctionsInjected, 1);
  assert.equal(diagnostics.lastFailure?.repeats, 4);
});

test("successful Agent execution clears repeat state and any pending correction", () => {
  const guard = new AgentToolGuard();
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  for (const id of ["call-1", "call-2"]) {
    startCall(guard, id, MISSING_CREATE_ARGS);
    endSchemaFailure(guard, id, errorText);
  }
  startCall(guard, "success-1", MISSING_CREATE_ARGS);
  endSuccess(guard, "success-1");
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );

  startCall(guard, "call-3", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "call-3", errorText);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
    "count must restart after success",
  );

  startCall(guard, "call-4", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "call-4", errorText);
  const result = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  assert.ok(appendedCorrectionText(result));
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 4);
  assert.equal(diagnostics.identicalResend, 2);
  assert.equal(diagnostics.correctionsInjected, 1);
});

test("different failure signature resets the count and corrects the new shape", () => {
  const guard = new AgentToolGuard();
  const createError = schemaErrorFor(MISSING_CREATE_ARGS);
  const resumeError = schemaErrorFor(MISSING_RESUME_ARGS);

  startCall(guard, "create-1", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "create-1", createError);
  startCall(guard, "resume-1", MISSING_RESUME_ARGS);
  endSchemaFailure(guard, "resume-1", resumeError);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  assert.equal(guard.diagnostics().schemaRejected, 2);
  assert.equal(guard.diagnostics().identicalResend, 0);

  startCall(guard, "resume-2", MISSING_RESUME_ARGS);
  endSchemaFailure(guard, "resume-2", resumeError);
  const result = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  const text = appendedCorrectionText(result);
  assert.ok(text);
  assert.match(text, /当前模式：resume/);
  assert.match(text, /缺少的必填字段：resume/);
  assert.match(text, /最简 resume 形状（4 个字段全部必填）/);
  assert.match(text, /"mode":"resume"/);
  assert.doesNotMatch(text, /最简 create 形状/);
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 3);
  assert.equal(diagnostics.identicalResend, 1);
  assert.equal(diagnostics.correctionsInjected, 1);
});

test("non-Agent and non-schema errors are ignored and do not reset schema repeat state", () => {
  const guard = new AgentToolGuard();
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);

  startCall(guard, "other-1", MISSING_CREATE_ARGS, "read");
  endSchemaFailure(guard, "other-1", errorText, "read");
  startCall(guard, "invalid-args", MISSING_CREATE_ARGS);
  endToolError(
    guard,
    "invalid-args",
    'Invalid arguments for tool "Agent": Tool arguments must be a JSON object',
  );
  startCall(guard, "item-error", MISSING_CREATE_ARGS);
  endToolError(
    guard,
    "item-error",
    "Error: invalid_request - item failed after execution",
  );
  startCall(guard, "other-success", MISSING_CREATE_ARGS, "read");
  endSuccess(guard, "other-success", "read");
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  assert.deepEqual(guard.diagnostics(), {
    schemaRejected: 0,
    identicalResend: 0,
    correctionsInjected: 0,
  });

  startCall(guard, "schema-1", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "schema-1", errorText);
  endToolError(guard, "interleaved-error", "Error: item-level failure");
  startCall(guard, "other-success-2", MISSING_CREATE_ARGS, "read");
  endSuccess(guard, "other-success-2", "read");
  startCall(guard, "schema-2", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "schema-2", errorText);
  const result = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  assert.ok(appendedCorrectionText(result));
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 2);
  assert.equal(diagnostics.identicalResend, 1);
  assert.equal(diagnostics.correctionsInjected, 1);
});

test("execute-stage errors with durationMs or non-leading schema text are not counted as schema failures", () => {
  const guard = new AgentToolGuard();
  const schemaError = schemaErrorFor(MISSING_CREATE_ARGS);
  const embeddedSchemaText =
    'Error: tool execution failed\n\nValidation failed for tool "Agent":\n  - subagent_arr.0.model: missing\n\nReceived arguments:\n{}';
  const sendError = (id: string, text: string, durationMs?: number): void => {
    startCall(guard, id, MISSING_CREATE_ARGS);
    guard.handleToolExecutionEnd({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "Agent",
      result: { content: [{ type: "text", text }], details: {} },
      isError: true,
      ...(durationMs === undefined ? {} : { durationMs }),
    });
  };

  sendError("embedded-no-duration", embeddedSchemaText);
  sendError("prefix-with-duration", schemaError, 15);
  sendError("embedded-with-duration", embeddedSchemaText, 15);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  assert.deepEqual(guard.diagnostics(), {
    schemaRejected: 0,
    identicalResend: 0,
    correctionsInjected: 0,
  });

  startCall(guard, "schema-1", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "schema-1", schemaError);
  sendError("interleaved-execute-error", embeddedSchemaText, 7);
  assert.equal(
    guard.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  assert.equal(guard.diagnostics().schemaRejected, 1);
  assert.equal(guard.diagnostics().identicalResend, 0);

  startCall(guard, "schema-2", MISSING_CREATE_ARGS);
  endSchemaFailure(guard, "schema-2", schemaError);
  const result = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  assert.ok(appendedCorrectionText(result));
  const diagnostics = guard.diagnostics();
  assert.equal(diagnostics.schemaRejected, 2);
  assert.equal(diagnostics.identicalResend, 1);
  assert.equal(diagnostics.correctionsInjected, 1);
});

test("unparseable validation errors fall back to generic create and resume shapes", () => {
  const guard = new AgentToolGuard();
  const rawArgs = { tasks: [{ label: "x" }] };
  const errorText =
    'Validation failed for tool "Agent":\n  - root: schema mismatch\n\nReceived arguments:\n{}';
  for (const id of ["call-1", "call-2"]) {
    startCall(guard, id, rawArgs);
    endSchemaFailure(guard, id, errorText);
  }
  const result = guard.handleContext({
    type: "context",
    messages: contextMessages(),
  });
  const text = appendedCorrectionText(result);
  assert.ok(text);
  assert.match(text, /当前模式：unknown/);
  assert.match(text, /无法从校验错误中可靠解析缺少的字段/);
  assert.match(text, /最简 create 形状（6 个字段全部必填；省略 resume）/);
  assert.match(text, /最简 resume 形状（4 个字段全部必填）/);
  assert.match(text, /<当前启用的确切 agent_type>/);
  assert.match(text, /<当前目录中的确切 provider\/modelId>/);
  assert.match(text, /<此前运行返回的真实 agent_id>/);
  assert.doesNotMatch(text, /provider-a\/|coder|explore/);
});

test("separate guard instances keep session state isolated and dispose clears pending state", () => {
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  const sessionA = new AgentToolGuard();
  const sessionB = new AgentToolGuard();

  for (const id of ["a-1", "a-2"]) {
    startCall(sessionA, id, MISSING_CREATE_ARGS);
    endSchemaFailure(sessionA, id, errorText);
  }
  startCall(sessionB, "b-1", MISSING_CREATE_ARGS);
  endSchemaFailure(sessionB, "b-1", errorText);
  assert.equal(
    sessionB.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
  assert.ok(
    appendedCorrectionText(
      sessionA.handleContext({ type: "context", messages: contextMessages() }),
    ),
  );
  assert.equal(sessionA.diagnostics().correctionsInjected, 1);
  assert.equal(sessionB.diagnostics().correctionsInjected, 0);

  const disposed = new AgentToolGuard();
  for (const id of ["d-1", "d-2"]) {
    startCall(disposed, id, MISSING_CREATE_ARGS);
    endSchemaFailure(disposed, id, errorText);
  }
  disposed.dispose();
  assert.equal(
    disposed.handleContext({ type: "context", messages: contextMessages() }),
    undefined,
  );
});

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeExtensionHarness(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-guard-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousSubagent = process.env.PI_SHARP_AGENTS_SUBAGENT;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_SHARP_AGENTS_SUBAGENT;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousSubagent === undefined)
      delete process.env.PI_SHARP_AGENTS_SUBAGENT;
    else process.env.PI_SHARP_AGENTS_SUBAGENT = previousSubagent;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const handlers = new Map<string, Handler>();
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  const entries: Array<{ customType: string; data: unknown }> = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => {};
    },
    registerTool: () => {},
    registerCommand: (
      name: string,
      command: { handler: (args: string, ctx: unknown) => unknown },
    ) => {
      commands.set(name, command.handler);
    },
    registerEntryRenderer: () => {},
    appendEntry: (customType: string, data: unknown) =>
      entries.push({ customType, data }),
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    mode: "print",
    hasUI: false,
    isProjectTrusted: () => false,
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => undefined,
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [], getAll: () => [] },
    scopedModels: [],
    ui: { notify: () => {}, setStatus: () => {} },
  } as unknown as ExtensionContext;
  sharpAgents(pi);
  const invoke = async (name: string, event: unknown = { type: name }) => {
    const handler = handlers.get(name);
    assert.ok(handler, `missing handler: ${name}`);
    return await handler(event, ctx);
  };
  return { ctx, commands, entries, invoke };
}

test("extension session lifecycle resets guard state per session and diagnostics expose counts", async (t) => {
  const harness = makeExtensionHarness(t);
  const errorText = schemaErrorFor(MISSING_CREATE_ARGS);
  await harness.invoke("session_start", { type: "session_start" });

  const failTwice = async () => {
    for (const id of ["call-1", "call-2"]) {
      await harness.invoke("tool_execution_start", {
        type: "tool_execution_start",
        toolCallId: id,
        toolName: "Agent",
        args: MISSING_CREATE_ARGS,
      });
      await harness.invoke("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId: id,
        toolName: "Agent",
        result: { content: [{ type: "text", text: errorText }], details: {} },
        isError: true,
      });
    }
  };

  await failTwice();
  const injected = await harness.invoke("context", {
    type: "context",
    messages: contextMessages(),
  });
  assert.ok(appendedCorrectionText(injected as AgentContextCorrectionResult));

  const diagnosticsCommand = harness.commands.get("agents");
  assert.ok(diagnosticsCommand, "missing /agents command");
  await diagnosticsCommand("", harness.ctx as ExtensionCommandContext);
  const diagnosticsEntry = harness.entries.at(-1);
  assert.ok(diagnosticsEntry);
  const diagnosticsText =
    (diagnosticsEntry.data as { text?: string }).text ?? "";
  assert.match(diagnosticsText, /## Agent schema guard/);
  assert.match(
    diagnosticsText,
    /schemaRejected: 2; identicalResend: 1; correctionsInjected: 1/,
  );
  assert.match(
    diagnosticsText,
    /last failure: signature=[0-9a-f]{12} mode=create missing=agent_type,model,thinking repeats=2/,
  );
  assert.doesNotMatch(diagnosticsText, /sk-test-secret/);
  assert.doesNotMatch(diagnosticsText, /secret prompt/);

  await harness.invoke("session_shutdown", {
    type: "session_shutdown",
    reason: "new",
  });
  assert.equal(
    await harness.invoke("context", {
      type: "context",
      messages: contextMessages(),
    }),
    undefined,
  );

  await harness.invoke("session_start", { type: "session_start" });
  await failTwice();
  const secondSessionInjected = await harness.invoke("context", {
    type: "context",
    messages: contextMessages(),
  });
  assert.ok(
    appendedCorrectionText(
      secondSessionInjected as AgentContextCorrectionResult,
    ),
  );
  await harness.invoke("session_shutdown", {
    type: "session_shutdown",
    reason: "test-cleanup",
  });
});
