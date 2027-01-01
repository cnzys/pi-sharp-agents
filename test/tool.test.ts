import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import {
  runToolCall,
  type AgentTool as CoreAgentTool,
  type AgentToolCallOutcome,
} from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  validateToolArguments,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import type {
  AgentRun,
  AgentToolInput,
  ConfigSnapshot,
  ExecutionRequest,
  ModelPoolEntry,
} from "../src/types.ts";
import { SUBAGENT_ENV } from "../src/constants.ts";
import {
  AgentParams,
  createAgentTool,
  prepareAgentArguments,
  type AgentToolRuntime,
} from "../src/tool.ts";
import { createRun } from "../src/run-record.ts";
import type { ExecutionManager } from "../src/execution-manager.ts";
import { RecordStore } from "../src/record-store.ts";
import { SessionStore } from "../src/session-store.ts";

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

type AgentTool = ReturnType<typeof createAgentTool>;

function clearSubagentMarker(t: TestContext): void {
  const previous = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  t.after(() => {
    if (previous === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previous;
  });
}

function validatePrepared(tool: AgentTool, prepared: unknown): AgentToolInput {
  return validateToolArguments(tool, {
    type: "toolCall",
    id: "prepared-call",
    name: "Agent",
    arguments: prepared as never,
  }) as AgentToolInput;
}

function prepareAndValidate(
  tool: AgentTool,
  arguments_: unknown,
): AgentToolInput {
  const prepared = (tool.prepareArguments?.(arguments_) ??
    arguments_) as AgentToolInput;
  return validatePrepared(tool, prepared);
}

async function prepareValidateAndExecute(
  tool: AgentTool,
  arguments_: unknown,
  ctx: ExtensionToolContext,
  onUpdate?: Parameters<AgentTool["execute"]>[3],
) {
  const prepared = (tool.prepareArguments?.(arguments_) ??
    arguments_) as AgentToolInput;
  const validated = validatePrepared(tool, prepared);
  const result = await tool.execute(
    "prepared-call",
    validated,
    undefined,
    onUpdate,
    ctx,
  );
  return { prepared, validated, result };
}

/** 运行 Pi 真实的 runToolCall（prepare -> schema -> execute），把 ctx 绑定为 execute 的第 5 个参数。 */
async function runRealToolCall(
  tool: AgentTool,
  arguments_: unknown,
  ctx: ExtensionToolContext,
): Promise<AgentToolCallOutcome> {
  const boundTool: CoreAgentTool = {
    ...tool,
    execute: (toolCallId, params, signal, onUpdate) =>
      tool.execute(toolCallId, params, signal, onUpdate, ctx),
  };
  return runToolCall(
    {
      type: "toolCall",
      id: "real-call",
      name: "Agent",
      arguments: arguments_ as never,
    },
    {
      tools: [boundTool],
      assistantMessage: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "real-call",
            name: "Agent",
            arguments: arguments_ as never,
          },
        ],
      } as unknown as AssistantMessage,
      context: { messages: [], tools: [boundTool] },
    },
  );
}

function assertSchemaRejectedOutcome(outcome: AgentToolCallOutcome): void {
  assert.equal(outcome.isError, true);
  assert.equal(
    outcome.durationMs,
    undefined,
    "execute must not run when schema validation fails",
  );
  assert.match(textOf(outcome.result), /Validation failed for tool "Agent"/);
}

test("Agent tool rejects create and resume delegation from a subagent process", async () => {
  const previous = process.env[SUBAGENT_ENV];
  process.env[SUBAGENT_ENV] = "1";
  try {
    const tool = createAgentTool({} as AgentToolRuntime);
    const created = await tool.execute(
      "nested-call",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "nested",
            agent_type: "coder",
            prompt: "Try to delegate again",
            model: "provider/model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      {} as ExtensionToolContext,
    );
    assert.equal(created.isError, true);
    assert.equal(created.details.results[0]?.error?.kind, "nested_delegation");
    assert.match(
      created.details.results[0]?.error?.message ?? "",
      /不能继续委派/,
    );

    const resumed = await tool.execute(
      "nested-resume-call",
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: "agent-existing",
            prompt: "Try to delegate again",
            label: "Nested resume",
          },
        ],
      },
      undefined,
      undefined,
      {} as ExtensionToolContext,
    );
    assert.equal(resumed.isError, true);
    assert.equal(resumed.details.results[0]?.error?.kind, "nested_delegation");
    assert.equal(resumed.details.results[0]?.label, "Nested resume");
  } finally {
    if (previous === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previous;
  }
});

test("Agent schema leaves the trimmed resume label length bound to runtime validation", () => {
  const items = AgentParams.properties.subagent_arr.items as unknown as {
    anyOf: Array<{
      properties: {
        label?: {
          minLength?: number;
          maxLength?: number;
          description?: string;
        };
      };
    }>;
  };
  const label = items.anyOf[1]?.properties.label;
  assert.ok(label);
  assert.equal(label.minLength, 1);
  assert.equal(label.maxLength, undefined);
  assert.match(label.description ?? "", /本次运行的新标题/);
  assert.match(label.description ?? "", /trim 后 1-80 字符/);
  assert.doesNotMatch(label.description ?? "", /本批次内唯一/);
});

test("new-task label schema retains its existing raw 80-character bound", () => {
  const tool = createAgentTool({} as AgentToolRuntime);
  const task = {
    mode: "create",
    agent_type: "coder",
    prompt: "test",
    model: "provider/model",
    thinking: "low",
  };
  const call = (label: string) => ({
    type: "toolCall" as const,
    id: "new-task-schema",
    name: "Agent",
    arguments: { subagent_arr: [{ ...task, label }] },
  });
  assert.doesNotThrow(() => validateToolArguments(tool, call("x".repeat(80))));
  assert.throws(
    () => validateToolArguments(tool, call(`  ${"x".repeat(80)}  `)),
    /80/,
  );
});

test("Agent tool does not execute the manager after a configuration error", async () => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    let managerCalls = 0;
    const runtime = {
      getConfig: () => config,
      getConfigError: () => "model_pool contains an invalid top-level field",
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({}),
      manager: {
        runBatch: () => {
          managerCalls += 1;
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: process.cwd(),
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    const result = await tool.execute(
      "configuration-error",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Check configuration",
            agent_type: "coder",
            prompt: "test",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.results[0]?.error?.kind, "configuration_error");
    assert.equal(
      result.details.results[0]?.error?.message,
      "model_pool contains an invalid top-level field",
    );
    assert.equal(managerCalls, 0);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool returns configuration_error instead of throwing before session state exists", async (t) => {
  clearSubagentMarker(t);
  const config = {
    version: 1,
    execution: {
      maxTasksPerCall: 8,
      maxConcurrency: 1,
      taskTimeoutSec: 10,
      agentScope: "user",
      confirmProjectAgents: false,
    },
    subagentExtensions: [],
    paths: {},
  } as unknown as ConfigSnapshot;
  // 加载时注册还没有会话状态：records/manager 在 session_start 之前保持 undefined。
  const runtime = {
    getConfig: () => config,
    getConfigError: () => undefined,
    getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
    getModelPoolEntries: () => ({}),
  } as unknown as AgentToolRuntime;
  const tool = createAgentTool(runtime);

  const created = await tool.execute(
    "uninitialized-create",
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Create before session start",
          agent_type: "coder",
          prompt: "test",
          model: "p/runtime-model",
          thinking: "low",
        },
      ],
    },
    undefined,
    undefined,
    {} as ExtensionToolContext,
  );
  assert.equal(created.isError, true);
  assert.ok(
    created.details.results.every(
      (run) => run.error?.kind === "configuration_error",
    ),
  );
  assert.match(
    created.details.results[0]?.error?.message ?? "",
    /会话状态尚未初始化/,
  );

  const resumed = await tool.execute(
    "uninitialized-resume",
    {
      subagent_arr: [
        {
          mode: "resume",
          label: "Resume before session start",
          resume: "agent-existing",
          prompt: "continue",
        },
      ],
    },
    undefined,
    undefined,
    {} as ExtensionToolContext,
  );
  assert.equal(resumed.isError, true);
  assert.ok(
    resumed.details.results.every(
      (run) => run.error?.kind === "configuration_error",
    ),
  );
  const resumedRun = resumed.details.results[0];
  assert.equal(resumedRun?.label, "Resume before session start");
  assert.equal(resumedRun?.agentType, "unknown");
  assert.equal(resumedRun?.requestedModel, "unknown");
  assert.equal(resumedRun?.requestedThinking, "off");
  assert.equal(resumedRun?.runIndex, 0);
});

test("Agent tool reads records/manager lazily so a load-time runtime can serve a later session", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-lazy-runtime-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const config = {
    version: 1,
    execution: {
      maxTasksPerCall: 8,
      maxConcurrency: 1,
      taskTimeoutSec: 10,
      agentScope: "user",
      confirmProjectAgents: false,
    },
    subagentExtensions: [],
    paths: {},
  } as unknown as ConfigSnapshot;
  let records: RecordStore | undefined;
  let manager: ExecutionManager | undefined;
  const runtime = {
    pi: { appendEntry: () => {} },
    get records() {
      return records;
    },
    get manager() {
      return manager;
    },
    getConfig: () => config,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        [
          "coder",
          {
            name: "coder",
            description: "coder",
            systemPrompt: "coder",
            source: "user",
            filePath: "coder.md",
            ignoredDirectives: [],
          },
        ],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({
      "runtime-model-low": {
        model: "p/runtime-model",
        thinking: "low",
        level: "M1",
        label: "runtime-model-low",
        tags: [],
        modalities: ["text"],
      } satisfies ModelPoolEntry,
    }),
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [model] },
    model,
    thinkingLevel: "low",
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);
  const params = {
    subagent_arr: [
      {
        mode: "create",
        label: "Serve later session",
        agent_type: "coder",
        prompt: "create",
        model: "p/runtime-model",
        thinking: "low",
      },
    ],
  };

  const before = await tool.execute(
    "before-session-state",
    params,
    undefined,
    undefined,
    ctx,
  );
  assert.equal(before.isError, true);
  assert.equal(before.details.results[0]?.error?.kind, "configuration_error");

  records = new RecordStore(new SessionStore(path.join(root, "sessions")));
  const activeRecords = records;
  manager = {
    isAgentBusy: () => false,
    runBatch: async (batch: ExecutionRequest[]) => {
      for (const request of batch) {
        request.run.status = "completed";
        request.record.runCount += 1;
        request.record.runs.push(request.run);
        activeRecords.save(request.record);
      }
      return batch.map((request) => request.run);
    },
  } as unknown as ExecutionManager;

  const after = await tool.execute(
    "after-session-state",
    params,
    undefined,
    undefined,
    ctx,
  );
  assert.equal(after.isError, false);
  assert.equal(after.details.results[0]?.status, "completed");
  assert.equal(activeRecords.all().length, 1);
});

test("Agent tool uses the current resume label and preserves visible metadata after a configuration error", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-resume-config-error-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const record = records.sessions.createRecord({
      id: "agent-visible",
      parentSessionId: "parent",
      label: "检查认证模块",
      definition: {
        name: "marker",
        description: "marker",
        systemPrompt: "marker",
        source: "user",
        filePath: "marker.md",
        ignoredDirectives: [],
      },
      model: "sharp-test/model-a",
      thinking: "high",
      cwd: root,
      projectTrusted: false,
    });
    record.runCount = 2;
    records.register(record, {
      appendEntry: () => {},
    } as unknown as ExtensionAPI);
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      getConfig: () => config,
      getConfigError: () => "model_pool contains an invalid top-level field",
      getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
      getModelPoolEntries: () => ({}),
      manager: {
        runBatch: () => {
          managerCalls += 1;
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const tool = createAgentTool(runtime);
    const result = await tool.execute(
      "resume-configuration-error",
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: record.id,
            prompt: "继续修复认证问题",
            label: "继续修复认证问题",
          },
        ],
      },
      undefined,
      undefined,
      {} as ExtensionToolContext,
    );
    const run = result.details.results[0];
    assert.equal(run?.error?.kind, "configuration_error");
    assert.equal(run?.label, "继续修复认证问题");
    assert.match(
      result.content[0]?.type === "text" ? result.content[0].text : "",
      /^### 继续修复认证问题 · failed$/m,
    );
    assert.equal(run?.agentType, "marker");
    assert.equal(run?.requestedModel, "sharp-test/model-a");
    assert.equal(run?.requestedThinking, "high");
    assert.equal(run?.runIndex, 3);
    assert.equal(run?.prompt, "继续修复认证问题");
    assert.equal(record.label, "检查认证模块");
    assert.equal(record.runCount, 2);
    assert.equal(record.runs.length, 0);

    const unknown = await tool.execute(
      "unknown-resume-configuration-error",
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: "agent-missing",
            prompt: "new instructions",
            label: "Investigate missing agent",
          },
        ],
      },
      undefined,
      undefined,
      {} as ExtensionToolContext,
    );
    const unknownRun = unknown.details.results[0];
    assert.equal(unknownRun?.error?.kind, "configuration_error");
    assert.equal(unknownRun?.label, "Investigate missing agent");
    assert.equal(unknownRun?.agentType, "unknown");
    assert.equal(unknownRun?.requestedModel, "unknown");
    assert.equal(unknownRun?.requestedThinking, "off");
    assert.equal(unknownRun?.runIndex, 0);
    assert.equal(managerCalls, 0);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool uses the current extension whitelist for create and resume without freezing it on records", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-tool-extensions-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    let config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: ["npm:create-approved"],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const requests: ExecutionRequest[] = [];
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        isAgentBusy: () => false,
        runBatch: async (batch: ExecutionRequest[]) => {
          requests.push(...batch);
          for (const request of batch) {
            request.run.status = "completed";
            request.record.runCount += 1;
            request.record.runs.push(request.run);
            if (request.run.kind === "create") {
              request.record.sessionFile = path.join(
                root,
                `${request.record.id}.jsonl`,
              );
              fs.writeFileSync(request.record.sessionFile, "{}\\n");
            }
            records.save(request.record);
          }
          return batch.map((request) => request.run);
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({
        "runtime-model-low": {
          model: "p/runtime-model",
          thinking: "low",
          level: "M1",
          label: "runtime-model-low",
          tags: [],
          modalities: ["text"],
        } satisfies ModelPoolEntry,
      }),
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    const created = await tool.execute(
      "create-with-whitelist",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Create",
            agent_type: "coder",
            prompt: "create",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(created.details.results[0]?.status, "completed");
    const agentId = created.details.results[0]!.agentId;
    assert.deepEqual(requests[0]?.extensions, ["npm:create-approved"]);
    assert.equal("extensions" in records.get(agentId)!, false);
    assert.equal("subagentExtensions" in records.get(agentId)!, false);

    config = { ...config, subagentExtensions: ["npm:resume-approved"] };
    const resumed = await tool.execute(
      "resume-with-current-whitelist",
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: agentId,
            prompt: "resume",
            label: "Resume with current whitelist",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(resumed.details.results[0]?.status, "completed");
    assert.equal(
      resumed.details.results[0]?.label,
      "Resume with current whitelist",
    );
    assert.equal(records.get(agentId)?.label, "Create");
    assert.deepEqual(requests[1]?.extensions, ["npm:resume-approved"]);

    await t.test(
      "prepareValidateAndExecute cleans cross-branch fields without changing raw arguments",
      async () => {
        const createWithCrossBranchFields = {
          subagent_arr: [
            {
              mode: "create",
              label: "Prepared create with cross-branch resume",
              agent_type: "coder",
              prompt: "create after prepare and validate",
              model: "p/runtime-model",
              thinking: "low",
              resume: "ignored-agent-id",
              unknown: "drop me",
            },
          ],
        };
        const createSnapshot = structuredClone(createWithCrossBranchFields);
        const { result: preparedCreateResult } =
          await prepareValidateAndExecute(
            tool,
            createWithCrossBranchFields,
            ctx,
          );
        assert.deepEqual(createWithCrossBranchFields, createSnapshot);
        assert.equal(preparedCreateResult.details.mode, "create");
        assert.equal(preparedCreateResult.details.results[0]?.kind, "create");
        assert.equal(
          preparedCreateResult.details.results[0]?.status,
          "completed",
          textOf(preparedCreateResult),
        );
        const createdAgentId = preparedCreateResult.details.results[0]!.agentId;

        const resumeWithCrossBranchFields = {
          subagent_arr: [
            {
              mode: "resume",
              label: "Prepared resume with cross-branch create fields",
              resume: createdAgentId,
              prompt: "resume after prepare and validate",
              agent_type: "ignored-type",
              model: "ignored/model",
              thinking: "high",
              unknown: "drop me",
            },
          ],
        };
        const resumeSnapshot = structuredClone(resumeWithCrossBranchFields);
        const { result: preparedResumeResult } =
          await prepareValidateAndExecute(
            tool,
            resumeWithCrossBranchFields,
            ctx,
          );
        assert.deepEqual(resumeWithCrossBranchFields, resumeSnapshot);
        assert.equal(preparedResumeResult.details.mode, "resume");
        assert.equal(preparedResumeResult.details.results[0]?.kind, "resume");
        assert.equal(
          preparedResumeResult.details.results[0]?.status,
          "completed",
          textOf(preparedResumeResult),
        );
        assert.equal(preparedResumeResult.details.results[0]?.runIndex, 2);

        const mixedWithCrossBranchFields = {
          subagent_arr: [
            {
              mode: "create",
              label: "Prepared mixed create",
              agent_type: "coder",
              prompt: "create in a mixed batch after prepare and validate",
              model: "p/runtime-model",
              thinking: "low",
              resume: "ignored-agent-id",
              unknown: "drop me",
            },
            {
              mode: "resume",
              label: "Prepared mixed resume",
              resume: agentId,
              prompt: "resume in a mixed batch after prepare and validate",
              agent_type: "ignored-type",
              model: "ignored/model",
              thinking: "high",
              unknown: "drop me",
            },
          ],
        };
        const mixedSnapshot = structuredClone(mixedWithCrossBranchFields);
        const requestCount = requests.length;
        const { result: preparedMixedResult } = await prepareValidateAndExecute(
          tool,
          mixedWithCrossBranchFields,
          ctx,
        );
        assert.deepEqual(mixedWithCrossBranchFields, mixedSnapshot);
        assert.equal(preparedMixedResult.details.mode, "mixed");
        assert.deepEqual(
          preparedMixedResult.details.results.map((run) => run.kind),
          ["create", "resume"],
        );
        assert.deepEqual(
          preparedMixedResult.details.results.map((run) => run.label),
          ["Prepared mixed create", "Prepared mixed resume"],
        );
        assert.deepEqual(
          preparedMixedResult.details.results.map((run) => run.status),
          ["completed", "completed"],
        );
        assert.deepEqual(
          preparedMixedResult.details.results.map((run) => run.runIndex),
          [1, 3],
        );
        assert.deepEqual(
          requests.slice(requestCount).map((request) => request.run.kind),
          ["create", "resume"],
        );
        assert.deepEqual(
          requests.slice(requestCount).map((request) => request.run.label),
          ["Prepared mixed create", "Prepared mixed resume"],
        );
      },
    );
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool rejects an unconfigured main combination when an executable configured candidate exists", async () => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const otherModel = {
      provider: "p",
      id: "other-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const runtime = {
      records: unusedRecords(),
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({
        "other-model-low": {
          model: "p/other-model",
          thinking: "low",
          level: "M1",
          label: "other-model-low",
          tags: [],
          modalities: ["text"],
        } satisfies ModelPoolEntry,
      }),
      manager: {
        runBatch: () => {
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: process.cwd(),
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model, otherModel] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    const params = {
      subagent_arr: [
        {
          mode: "create",
          label: "Inspect runtime model",
          agent_type: "coder",
          prompt: "test",
          model: "p/runtime-model",
          thinking: "medium",
        },
      ],
    } as AgentToolInput;
    const result = await tool.execute(
      "unconfigured",
      params,
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, true);
    assert.equal(
      result.details.results[0]?.error?.kind,
      "model_unavailable",
      JSON.stringify(result.details.results[0]?.error),
    );
    assert.match(
      result.details.results[0]?.error?.message ?? "",
      /不是可用的已配置组合/,
    );
    const unconfiguredThinking = await tool.execute(
      "unconfigured-thinking",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Inspect high thinking",
            agent_type: "coder",
            prompt: "test",
            model: "p/runtime-model",
            thinking: "high",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(
      unconfiguredThinking.details.results[0]?.error?.kind,
      "model_unavailable",
    );
    assert.match(
      unconfiguredThinking.details.results[0]?.error?.message ?? "",
      /p\/runtime-model \+ high/,
    );
    const unconfiguredMain = await tool.execute(
      "unconfigured-main",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Inspect main combination",
            agent_type: "coder",
            prompt: "test",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(
      unconfiguredMain.details.results[0]?.error?.kind,
      "model_unavailable",
    );
    assert.match(
      unconfiguredMain.details.results[0]?.error?.message ?? "",
      /p\/runtime-model \+ low/,
    );
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool with an all-orphan pool falls back only to the exact main combination", async () => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const otherAvailable = {
      provider: "p",
      id: "other-available",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const runtime = {
      records: unusedRecords(),
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({
        "other-model-low": {
          model: "p/other-model",
          thinking: "low",
          level: "M1",
          label: "other-model-low",
          tags: [],
          modalities: ["text"],
        } satisfies ModelPoolEntry,
      }),
      manager: {
        runBatch: () => {
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: process.cwd(),
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model, otherAvailable] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    for (const [callId, requestedModel, thinking] of [
      ["fallback-other-thinking", "p/runtime-model", "medium"],
      ["fallback-other-thinking-high", "p/runtime-model", "high"],
      ["fallback-other-model", "p/other-available", "low"],
      ["fallback-orphan-model", "p/other-model", "low"],
    ] as const) {
      const result = await tool.execute(
        callId,
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Reject non-exact fallback",
              agent_type: "coder",
              prompt: "test",
              model: requestedModel,
              thinking,
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(
        result.details.results[0]?.error?.kind,
        "model_unavailable",
        `${requestedModel} + ${thinking}`,
      );
      assert.ok(
        result.details.results[0]?.error?.message?.includes(
          `${requestedModel} + ${thinking}`,
        ),
      );
    }
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool requires a non-empty task title for every new task", async () => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  try {
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    let managerCalls = 0;
    const runtime = {
      records: unusedRecords(),
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
      getModelPoolEntries: () => ({}),
      manager: {
        runBatch: () => {
          managerCalls += 1;
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const tool = createAgentTool(runtime);
    for (const label of [undefined, ""]) {
      const params = {
        subagent_arr: [
          {
            mode: "create",
            label,
            agent_type: "coder",
            prompt: "test",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      } as unknown as AgentToolInput;
      assert.throws(
        () => prepareAndValidate(tool, params),
        /Validation failed/,
      );
      assertSchemaRejectedOutcome(
        await runRealToolCall(tool, params, {} as ExtensionToolContext),
      );
    }
    const { result } = await prepareValidateAndExecute(
      tool,
      {
        subagent_arr: [
          {
            mode: "create",
            label: "   ",
            agent_type: "coder",
            prompt: "test",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      {} as ExtensionToolContext,
    );
    assert.equal(result.details.results[0]?.error?.kind, "invalid_request");
    assert.match(
      result.details.results[0]?.error?.message ?? "",
      /必须提供 label/,
    );
    assert.equal(managerCalls, 0);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool accepts distinct task titles that share one model and thinking level", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-tool-titles-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 2,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        runBatch: async (requests: Array<{ run: AgentRun }>) => {
          managerCalls += 1;
          return requests.map(({ run }) => {
            run.status = "completed";
            run.metrics.executionMs = 1000;
            return run;
          });
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({
        "runtime-model-low": {
          model: "p/runtime-model",
          thinking: "low",
          level: "M1",
          label: "runtime-model-low",
          tags: [],
          modalities: ["text"],
        } satisfies ModelPoolEntry,
      }),
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    const result = await tool.execute(
      "shared-model-titles",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Inspect authentication",
            agent_type: "coder",
            prompt: "Inspect authentication",
            model: "p/runtime-model",
            thinking: "low",
          },
          {
            mode: "create",
            label: "Inspect authorization",
            agent_type: "coder",
            prompt: "Inspect authorization",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, false);
    assert.deepEqual(
      result.details.results.map((run) => run.label),
      ["Inspect authentication", "Inspect authorization"],
    );
    assert.deepEqual(
      records
        .all()
        .map((record) => record.label)
        .sort(),
      ["Inspect authentication", "Inspect authorization"],
    );
    assert.equal(managerCalls, 1);

    const withEmptyResume = {
      subagent_arr: [
        {
          mode: "create",
          label: "Create with empty resume",
          agent_type: "coder",
          prompt: "create after preprocessing",
          model: "p/runtime-model",
          thinking: "low",
          resume: "",
        },
      ],
    };
    const snapshot = structuredClone(withEmptyResume);
    const preparedCreate = await prepareValidateAndExecute(
      tool,
      withEmptyResume,
      ctx,
    );
    assert.equal(
      preparedCreate.prepared.subagent_arr[0] &&
        "resume" in preparedCreate.prepared.subagent_arr[0],
      false,
    );
    assert.deepEqual(withEmptyResume, snapshot);
    assert.equal(preparedCreate.result.details.results[0]?.kind, "create");
    assert.equal(
      preparedCreate.result.details.results[0]?.status,
      "completed",
      textOf(preparedCreate.result),
    );
    assert.equal(managerCalls, 2);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent tool accepts duplicate task titles in the same batch", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-dup-titles-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 2,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        runBatch: async (requests: Array<{ run: AgentRun }>) => {
          managerCalls += 1;
          return requests.map(({ run }) => {
            run.status = "completed";
            run.metrics.executionMs = 1000;
            return run;
          });
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({
        "runtime-model-low": {
          model: "p/runtime-model",
          thinking: "low",
          level: "M1",
          label: "runtime-model-low",
          tags: [],
          modalities: ["text"],
        } satisfies ModelPoolEntry,
      }),
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const result = await createAgentTool(runtime).execute(
      "duplicate-titles",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Inspect runtime model",
            agent_type: "coder",
            prompt: "first",
            model: "p/runtime-model",
            thinking: "low",
          },
          {
            mode: "create",
            label: "Inspect runtime model",
            agent_type: "coder",
            prompt: "second",
            model: "p/runtime-model",
            thinking: "low",
          },
          {
            mode: "create",
            label: "  Inspect runtime model  ",
            agent_type: "coder",
            prompt: "third",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(result.isError, false, textOf(result));
    assert.deepEqual(
      result.details.results.map((run) => run.status),
      ["completed", "completed", "completed"],
    );
    assert.deepEqual(
      result.details.results.map((run) => run.label.trim()),
      [
        "Inspect runtime model",
        "Inspect runtime model",
        "Inspect runtime model",
      ],
    );
    assert.equal(managerCalls, 1);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("resume schema accepts a padded 80-character label and stores independent trimmed run labels", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-resume-labels-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const model = {
      provider: "p",
      id: "runtime-model",
      input: ["text"],
      reasoning: true,
      contextWindow: 1000,
    } as Model<Api>;
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const requests: ExecutionRequest[] = [];
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        isAgentBusy: () => false,
        runBatch: async (batch: ExecutionRequest[]) => {
          requests.push(...batch);
          for (const request of batch) {
            request.run.status = "completed";
            request.run.output = `completed: ${request.run.label}`;
            request.record.runCount = Math.max(
              request.record.runCount,
              request.run.runIndex,
            );
            request.record.runs.push(request.run);
            if (request.run.kind === "create") {
              request.record.sessionFile = path.join(
                root,
                `${request.record.id}.jsonl`,
              );
              fs.writeFileSync(request.record.sessionFile, "{}\n");
            }
            records.save(request.record);
          }
          return batch.map((request) => request.run);
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "user",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({}),
    } as unknown as AgentToolRuntime;
    const ctx = {
      cwd: root,
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      isProjectTrusted: () => false,
    } as unknown as ExtensionToolContext;
    const tool = createAgentTool(runtime);
    const created = await tool.execute(
      "create-original",
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Original task",
            agent_type: "coder",
            prompt: "create",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    const agentId = created.details.results[0]!.agentId;
    const paddedLabel = `  ${"x".repeat(80)}  `;
    const firstArgs = validateToolArguments(tool, {
      type: "toolCall",
      id: "resume-first-label",
      name: "Agent",
      arguments: {
        subagent_arr: [
          {
            mode: "resume",
            resume: agentId,
            prompt: "fix authentication",
            label: paddedLabel,
          },
        ],
      },
    }) as AgentToolInput;
    assert.equal(firstArgs.subagent_arr[0]?.label, paddedLabel);
    const first = await tool.execute(
      "resume-first-label",
      firstArgs,
      undefined,
      undefined,
      ctx,
    );
    const second = await tool.execute(
      "resume-second-label",
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: agentId,
            prompt: "verify authentication",
            label: "Verify authentication",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(first.details.results[0]?.label, "x".repeat(80));
    assert.equal(first.details.results[0]?.runIndex, 2);
    assert.equal(second.details.results[0]?.label, "Verify authentication");
    assert.equal(second.details.results[0]?.runIndex, 3);
    assert.match(
      textOf(first),
      new RegExp(`^### ${"x".repeat(80)} · completed$`, "m"),
    );
    assert.match(textOf(second), /^### Verify authentication · completed$/m);
    assert.deepEqual(
      requests.map((request) => request.run.label),
      ["Original task", "x".repeat(80), "Verify authentication"],
    );
    assert.ok(requests.every((request) => request.record.id === agentId));
    assert.ok(
      requests.every((request) => request.record.agentType === "coder"),
    );
    assert.ok(
      requests.every(
        (request) => request.run.requestedModel === "p/runtime-model",
      ),
    );
    assert.ok(
      requests.every((request) => request.run.requestedThinking === "low"),
    );
    const record = records.get(agentId)!;
    assert.equal(record.label, "Original task");
    assert.deepEqual(
      record.runs.map((run) => run.label),
      ["Original task", "x".repeat(80), "Verify authentication"],
    );
    const persisted = records.sessions.loadRecord(record.recordPath);
    assert.equal(persisted.label, "Original task");
    assert.deepEqual(
      persisted.runs.map((run) => run.label),
      ["Original task", "x".repeat(80), "Verify authentication"],
    );
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("invalid resume labels are rejected before execution or persistence side effects", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-invalid-resume-labels-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const record = records.sessions.createRecord({
      id: "agent-existing",
      parentSessionId: "parent",
      label: "Original title",
      definition: {
        name: "coder",
        description: "coder",
        systemPrompt: "coder",
        source: "user",
        filePath: "coder.md",
        ignoredDirectives: [],
      },
      model: "p/runtime-model",
      thinking: "low",
      cwd: root,
      projectTrusted: false,
    });
    const historical = createRun(record, "create", "original prompt");
    historical.status = "completed";
    record.runCount = 1;
    record.runs.push(historical);
    records.save(record);
    const persistedBefore = fs.readFileSync(record.recordPath, "utf8");
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
      getModelPoolEntries: () => ({}),
      manager: {
        isAgentBusy: () => {
          managerCalls += 1;
          return false;
        },
        runBatch: async () => {
          managerCalls += 1;
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const tool = createAgentTool(runtime);
    for (const label of [undefined, ""]) {
      const arguments_ = {
        subagent_arr: [
          { mode: "resume", resume: record.id, prompt: "continue", label },
        ],
      };
      assert.throws(
        () => prepareAndValidate(tool, arguments_),
        /Validation failed/,
      );
      assertSchemaRejectedOutcome(
        await runRealToolCall(tool, arguments_, {} as ExtensionToolContext),
      );
      assert.equal(managerCalls, 0);
    }
    for (const label of [
      "   ",
      "x".repeat(81),
      "two\nlines",
      "two\rlines",
      "two\0lines",
    ]) {
      const { result } = await prepareValidateAndExecute(
        tool,
        {
          subagent_arr: [
            { mode: "resume", resume: record.id, prompt: "continue", label },
          ],
        },
        {} as ExtensionToolContext,
      );
      assert.equal(result.details.results[0]?.error?.kind, "invalid_request");
      assert.equal(result.details.results[0]?.label, "（缺少任务标题）");
      assert.match(
        result.details.results[0]?.error?.message ?? "",
        /resume 必须提供 label|无效的 resume label/,
      );
      assert.equal(managerCalls, 0);
      assert.equal(record.runCount, 1);
      assert.deepEqual(record.runs, [historical]);
      assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
    }
    const tooLongArgs = validateToolArguments(tool, {
      type: "toolCall",
      id: "too-long-resume-label",
      name: "Agent",
      arguments: {
        subagent_arr: [
          {
            mode: "resume",
            resume: record.id,
            prompt: "continue",
            label: `  ${"y".repeat(81)}  `,
          },
        ],
      },
    }) as AgentToolInput;
    const tooLong = await tool.execute(
      "too-long-resume-label",
      tooLongArgs,
      undefined,
      undefined,
      {} as ExtensionToolContext,
    );
    assert.equal(tooLong.details.results[0]?.error?.kind, "invalid_request");
    assert.equal(tooLong.details.results[0]?.label, "（缺少任务标题）");
    assert.match(
      tooLong.details.results[0]?.error?.message ?? "",
      /无效的 resume label/,
    );
    assert.equal(managerCalls, 0);
    assert.equal(record.runCount, 1);
    assert.deepEqual(record.runs, [historical]);
    assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
    const { result: missingPrompt } = await prepareValidateAndExecute(
      tool,
      {
        subagent_arr: [
          {
            mode: "resume",
            resume: record.id,
            prompt: "   ",
            label: "  Missing prompt title  ",
          },
        ],
      },
      {} as ExtensionToolContext,
    );
    assert.equal(
      missingPrompt.details.results[0]?.error?.kind,
      "invalid_request",
    );
    assert.equal(
      missingPrompt.details.results[0]?.label,
      "Missing prompt title",
    );
    assert.equal(managerCalls, 0);
    assert.equal(record.runCount, 1);
    assert.deepEqual(record.runs, [historical]);
    assert.equal(fs.readFileSync(record.recordPath, "utf8"), persistedBefore);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("unknown resume agents report the validated current-run label", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-unknown-resume-label-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const config = {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot;
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
      getModelPoolEntries: () => ({}),
      manager: {
        runBatch: async () => {
          managerCalls += 1;
          throw new Error("must not execute");
        },
      },
    } as unknown as AgentToolRuntime;
    const tool = createAgentTool(runtime);
    for (const agentId of [
      "agent-missing",
      "none",
      "create",
      "placeholder",
      "__create__",
      "__new__",
    ]) {
      const arguments_ = {
        subagent_arr: [
          {
            mode: "resume",
            resume: agentId,
            prompt: "continue",
            label: "  Investigate missing agent  ",
          },
        ],
      };
      const snapshot = structuredClone(arguments_);
      const { result } = await prepareValidateAndExecute(
        tool,
        arguments_,
        {} as ExtensionToolContext,
      );
      assert.deepEqual(arguments_, snapshot);
      assert.equal(result.details.results[0]?.kind, "resume");
      assert.equal(result.details.results[0]?.error?.kind, "unknown_resume");
      assert.equal(
        result.details.results[0]?.label,
        "Investigate missing agent",
      );
      assert.match(
        result.details.results[0]?.error?.message ?? "",
        /真实 agent_id/,
      );
      assert.match(
        result.details.results[0]?.error?.message ?? "",
        /mode=create/,
      );
      assert.match(
        result.details.results[0]?.error?.message ?? "",
        /\{ mode: create, label, agent_type, model, thinking, prompt \}/,
      );
      assert.match(
        result.details.results[0]?.error?.message ?? "",
        /绝不虚构 ID/,
      );
      assert.match(textOf(result), /^### Investigate missing agent · failed$/m);
    }
    assert.equal(managerCalls, 0);
    assert.equal(records.all().length, 0);
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("Agent schema accepts mixed create and resume items but rejects cross-branch fields", () => {
  const tool = createAgentTool({} as AgentToolRuntime);
  const create = {
    mode: "create",
    label: "Create a reviewer",
    agent_type: "reviewer",
    prompt: "Review the changes",
    model: "provider/model",
    thinking: "high",
  };
  const resume = {
    mode: "resume",
    label: "Continue implementation",
    resume: "agent-existing",
    prompt: "Fix the review findings",
  };
  const validate = (arguments_: unknown) =>
    validateToolArguments(tool, {
      type: "toolCall",
      id: "mixed-schema",
      name: "Agent",
      arguments: arguments_ as never,
    });
  assert.doesNotThrow(() => validate({ subagent_arr: [create, resume] }));
  assert.doesNotThrow(() =>
    validate({ subagent_arr: [resume, create, resume] }),
  );
  assert.throws(
    () =>
      validate({
        resume: "agent-existing",
        prompt: "old form",
        label: "Old form",
      }),
    /subagent_arr: missing|unknown field/,
  );
  for (const invalid of [
    { ...resume, agent_type: "coder" },
    { ...resume, model: "provider/model" },
    { ...resume, thinking: "low" },
    { ...create, resume: "agent-existing" },
  ]) {
    assert.throws(
      () => validate({ subagent_arr: [invalid] }),
      /additional|unexpected|unknown field|property|union|schema/i,
    );
  }
  assert.match(
    tool.description,
    /subagent_arr：必填数组，内部的每个对象都是一个委派操作/,
  );
  assert.match(tool.description, /数组里的对象必须是以下两种抽象类型之一/);
  assert.match(tool.description, /create对象 —— 由以下 6 个必填属性组成/);
  assert.match(tool.description, /resume对象 —— 由以下 4 个必填属性组成/);
  assert.match(tool.description, /根据元素类型填写其自身的必填字段/);
  assert.match(tool.description, /绝不虚构 agent_id/);
  assert.match(tool.promptSnippet ?? "", /只接受 subagent_arr/);
  assert.match(
    tool.promptSnippet ?? "",
    /create=\{mode:create,label,agent_type,model,thinking,prompt\}/,
  );
  assert.match(
    tool.promptSnippet ?? "",
    /resume=\{mode:resume,label,resume,prompt\}/,
  );
  const createExampleText =
    tool.description.match(/^create 示例：(\{.*\})$/m)?.[1];
  const resumeExampleText =
    tool.description.match(/^resume 示例：(\{.*\})$/m)?.[1];
  assert.ok(createExampleText);
  assert.ok(resumeExampleText);
  const createExample = JSON.parse(createExampleText) as {
    subagent_arr: Array<Record<string, unknown>>;
  };
  const resumeExample = JSON.parse(resumeExampleText) as {
    subagent_arr: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(createExample), ["subagent_arr"]);
  assert.deepEqual(Object.keys(resumeExample), ["subagent_arr"]);
  assert.deepEqual(Object.keys(createExample.subagent_arr[0]!).sort(), [
    "agent_type",
    "label",
    "mode",
    "model",
    "prompt",
    "thinking",
  ]);
  assert.deepEqual(Object.keys(resumeExample.subagent_arr[0]!).sort(), [
    "label",
    "mode",
    "prompt",
    "resume",
  ]);
  assert.doesNotMatch(
    `${tool.description}\n${tool.promptSnippet ?? ""}`,
    /legacy|top-level/i,
  );
  assert.deepEqual(Object.keys(AgentParams.properties), ["subagent_arr"]);
  assert.deepEqual(AgentParams.required, ["subagent_arr"]);
  assert.equal(
    (AgentParams as unknown as { additionalProperties?: boolean })
      .additionalProperties,
    false,
  );
  const items = AgentParams.properties.subagent_arr.items as unknown as {
    anyOf: Array<{
      required: string[];
      additionalProperties: boolean;
      properties: { mode: { const: string } };
    }>;
  };
  assert.deepEqual(items.anyOf[0]?.properties.mode.const, "create");
  assert.deepEqual(items.anyOf[0]?.required, [
    "mode",
    "label",
    "agent_type",
    "model",
    "thinking",
    "prompt",
  ]);
  assert.equal(items.anyOf[0]?.additionalProperties, false);
  assert.deepEqual(items.anyOf[1]?.properties.mode.const, "resume");
  assert.deepEqual(items.anyOf[1]?.required, [
    "mode",
    "label",
    "resume",
    "prompt",
  ]);
  assert.equal(items.anyOf[1]?.additionalProperties, false);
  const array = AgentParams.properties.subagent_arr as unknown as {
    minItems: number;
    maxItems: number;
  };
  assert.equal(array.minItems, 1);
  assert.equal(array.maxItems, 8);
});

test("prepareAgentArguments applies mode whitelists without mutating the input", () => {
  const input = {
    subagent_arr: [
      {
        mode: "create",
        label: "Create",
        agent_type: "coder",
        prompt: "work",
        model: "p/runtime-model",
        thinking: "low",
        resume: "cross-branch",
        unknown: "drop me",
      },
      {
        mode: "resume",
        label: "Resume",
        resume: "agent-existing",
        prompt: "continue",
        agent_type: "cross-branch",
        model: "cross-branch/model",
        thinking: "high",
        unknown: "",
      },
    ],
  };
  const snapshot = structuredClone(input);
  const prepared = prepareAgentArguments(input);
  assert.deepEqual(prepared, {
    subagent_arr: [
      {
        mode: "create",
        label: "Create",
        agent_type: "coder",
        prompt: "work",
        model: "p/runtime-model",
        thinking: "low",
      },
      {
        mode: "resume",
        label: "Resume",
        resume: "agent-existing",
        prompt: "continue",
      },
    ],
  });
  assert.notEqual(prepared, input);
  assert.notEqual(prepared.subagent_arr, input.subagent_arr);
  assert.notEqual(prepared.subagent_arr[0], input.subagent_arr[0]);
  assert.notEqual(prepared.subagent_arr[1], input.subagent_arr[1]);
  assert.deepEqual(input, snapshot);
  assert.doesNotThrow(() =>
    validatePrepared(createAgentTool({} as AgentToolRuntime), prepared),
  );
});

function unusedRecords(): RecordStore {
  return new RecordStore(
    new SessionStore(path.join(os.tmpdir(), "pi-sharp-unused-records")),
  );
}

function nonExecutingRuntime(counter: {
  managerCalls: number;
}): AgentToolRuntime {
  const config = {
    version: 1,
    execution: {
      maxTasksPerCall: 8,
      maxConcurrency: 1,
      taskTimeoutSec: 10,
      agentScope: "user",
      confirmProjectAgents: false,
    },
    subagentExtensions: [],
    paths: {},
  } as unknown as ConfigSnapshot;
  return {
    records: unusedRecords(),
    getConfig: () => config,
    getConfigError: () => undefined,
    getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
    getModelPoolEntries: () => ({}),
    manager: {
      runBatch: async () => {
        counter.managerCalls += 1;
        return [];
      },
    },
  } as unknown as AgentToolRuntime;
}

test("schema rejects missing or invalid modes and malformed inputs without execution", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const tool = createAgentTool(nonExecutingRuntime(counter));
  const validCreate = {
    mode: "create",
    label: "Create",
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };
  const validResume = {
    mode: "resume",
    label: "Resume",
    resume: "agent-existing",
    prompt: "continue",
  };
  const oldForms = [
    { resume: "agent-existing", prompt: "continue", label: "Resume" },
    { label: "Resume" },
    { prompt: "continue" },
    { resume: "agent-existing" },
    { subagent_arr: [validCreate], resume: "agent-existing" },
    { subagent_arr: [validCreate], label: "Unexpected" },
    { subagent_arr: [validCreate], prompt: "Unexpected" },
    {},
    { subagent_arr: [] },
    { subagent_arr: null },
    { subagent_arr: {} },
    null,
    [],
  ];
  for (const arguments_ of oldForms) {
    const snapshot = structuredClone(arguments_);
    assert.throws(
      () => prepareAndValidate(tool, arguments_),
      /Validation failed/,
    );
    assert.deepEqual(arguments_, snapshot);
  }
  const invalidModeTasks: unknown[] = [
    {
      label: "Missing mode resume",
      resume: "agent-existing",
      prompt: "continue",
    },
    {
      label: "Missing mode create",
      agent_type: "coder",
      prompt: "work",
      model: "p/runtime-model",
      thinking: "low",
    },
    {
      label: "Wrong discriminator",
      agent_type: "coder",
      prompt: "work",
      model: "p/runtime-model",
      thinking: "low",
      running_mode: "create",
    },
    ...[undefined, null, "", "CREATE", " create", "resume ", "other", 0].map(
      (mode) => ({
        ...validCreate,
        mode,
        resume: "agent-existing",
      }),
    ),
  ];
  for (const task of invalidModeTasks) {
    const arguments_ = { subagent_arr: [task] };
    const snapshot = structuredClone(arguments_);
    const prepared = tool.prepareArguments?.(arguments_) as {
      subagent_arr: Array<Record<string, unknown>>;
    };
    assert.equal(
      prepared.subagent_arr[0]?.mode,
      (task as Record<string, unknown>).mode,
    );
    assert.throws(() => validatePrepared(tool, prepared), /Validation failed/);
    assert.deepEqual(arguments_, snapshot);
  }
  for (const task of [null, "task", 42, []]) {
    const arguments_ = { subagent_arr: [task] };
    const snapshot = structuredClone(arguments_);
    const prepared = tool.prepareArguments?.(
      arguments_,
    ) as unknown as typeof arguments_;
    assert.deepEqual(prepared, arguments_);
    assert.throws(() => validatePrepared(tool, prepared), /Validation failed/);
    assert.deepEqual(arguments_, snapshot);
  }
  for (const arguments_ of [
    null,
    {},
    { subagent_arr: [] },
    { subagent_arr: [validCreate, { ...validCreate, mode: "" }] },
    { subagent_arr: [{ ...validCreate, mode: "other" }] },
    { subagent_arr: [null] },
  ]) {
    const snapshot = structuredClone(arguments_);
    assert.throws(
      () => prepareAndValidate(tool, arguments_),
      /Validation failed/,
    );
    assertSchemaRejectedOutcome(
      await runRealToolCall(tool, arguments_, {} as ExtensionToolContext),
    );
    assert.deepEqual(arguments_, snapshot);
  }
  for (const [task, fields] of [
    [validCreate, ["label", "agent_type", "prompt", "model", "thinking"]],
    [validResume, ["label", "resume", "prompt"]],
  ] as const) {
    for (const field of fields) {
      const incomplete = { ...task } as Record<string, unknown>;
      delete incomplete[field];
      assert.throws(
        () => prepareAndValidate(tool, { subagent_arr: [incomplete] }),
        /Validation failed/,
        field,
      );
    }
  }
  assert.equal(counter.managerCalls, 0);
});

test("prepare strips every exact empty allowed field but preserves mode and schema rejects the result", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const tool = createAgentTool(nonExecutingRuntime(counter));
  const arguments_ = {
    subagent_arr: [
      {
        mode: "create",
        label: "",
        prompt: "",
        agent_type: "",
        model: "",
        thinking: "",
        resume: "",
      },
    ],
  };
  const snapshot = structuredClone(arguments_);
  const prepared = tool.prepareArguments?.(arguments_) as AgentToolInput;
  assert.deepEqual(prepared, { subagent_arr: [{ mode: "create" }] });
  assert.notEqual(prepared, arguments_);
  assert.notEqual(prepared.subagent_arr[0], arguments_.subagent_arr[0]);
  assert.deepEqual(arguments_, snapshot);
  assert.throws(() => validatePrepared(tool, prepared), /Validation failed/);
  const outcome = await runRealToolCall(
    tool,
    arguments_,
    {} as ExtensionToolContext,
  );
  assertSchemaRejectedOutcome(outcome);
  assert.doesNotMatch(textOf(outcome.result), /unknown_resume/i);

  const emptyResume = {
    subagent_arr: [{ mode: "resume", label: "", resume: "", prompt: "" }],
  };
  const preparedResume = tool.prepareArguments?.(emptyResume) as AgentToolInput;
  assert.deepEqual(preparedResume, { subagent_arr: [{ mode: "resume" }] });
  assert.throws(
    () => validatePrepared(tool, preparedResume),
    /Validation failed/,
  );
  const resumeOutcome = await runRealToolCall(
    tool,
    emptyResume,
    {} as ExtensionToolContext,
  );
  assertSchemaRejectedOutcome(resumeOutcome);
  assert.doesNotMatch(textOf(resumeOutcome.result), /unknown_resume/i);
  assert.equal(counter.managerCalls, 0);
});

test("an incomplete item with an empty resume is rejected by schema rather than reaching unknown_resume", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const tool = createAgentTool(nonExecutingRuntime(counter));
  const arguments_ = {
    subagent_arr: [
      {
        mode: "create",
        label: "Incomplete create",
        prompt: "work",
        resume: "",
      },
    ],
  };
  const snapshot = structuredClone(arguments_);
  const prepared = tool.prepareArguments?.(arguments_) as AgentToolInput;
  assert.deepEqual(prepared, {
    subagent_arr: [
      { mode: "create", label: "Incomplete create", prompt: "work" },
    ],
  });
  assert.deepEqual(arguments_, snapshot);
  assert.throws(() => validatePrepared(tool, prepared), /Validation failed/);
  const outcome = await runRealToolCall(
    tool,
    arguments_,
    {} as ExtensionToolContext,
  );
  assertSchemaRejectedOutcome(outcome);
  assert.doesNotMatch(textOf(outcome.result), /unknown_resume/i);
  assert.equal(counter.managerCalls, 0);
});

test("whitespace-only task fields are preserved and remain schema or invalid_request errors", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const tool = createAgentTool(nonExecutingRuntime(counter));
  const validCreate = {
    mode: "create",
    label: "Create",
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };
  for (const field of ["label", "agent_type", "prompt", "model"] as const) {
    const arguments_ = { subagent_arr: [{ ...validCreate, [field]: " \t " }] };
    const snapshot = structuredClone(arguments_);
    const { prepared, result } = await prepareValidateAndExecute(
      tool,
      arguments_,
      {} as ExtensionToolContext,
    );
    assert.equal(
      (prepared.subagent_arr[0] as unknown as Record<string, unknown>)[field],
      " \t ",
    );
    assert.deepEqual(arguments_, snapshot);
    assert.equal(result.details.results[0]?.error?.kind, "invalid_request");
  }
  const whitespaceThinking = {
    subagent_arr: [{ ...validCreate, thinking: "   " }],
  };
  const preparedThinking = (tool.prepareArguments?.(whitespaceThinking) ??
    whitespaceThinking) as AgentToolInput;
  assert.equal(
    (preparedThinking.subagent_arr[0] as unknown as Record<string, unknown>)
      .thinking,
    "   ",
  );
  assert.throws(
    () => validatePrepared(tool, preparedThinking),
    /Validation failed/,
  );
  assertSchemaRejectedOutcome(
    await runRealToolCall(tool, whitespaceThinking, {} as ExtensionToolContext),
  );
  const whitespaceResume = {
    subagent_arr: [
      { mode: "resume", label: "Resume", resume: " \t ", prompt: "continue" },
    ],
  };
  const snapshot = structuredClone(whitespaceResume);
  const resumed = await prepareValidateAndExecute(
    tool,
    whitespaceResume,
    {} as ExtensionToolContext,
  );
  assert.equal(
    (resumed.prepared.subagent_arr[0] as unknown as Record<string, unknown>)
      .resume,
    " \t ",
  );
  assert.deepEqual(whitespaceResume, snapshot);
  assert.equal(
    resumed.result.details.results[0]?.error?.kind,
    "invalid_request",
  );
  assert.match(
    resumed.result.details.results[0]?.error?.message ?? "",
    /必须提供 resume/,
  );
  assert.match(
    resumed.result.details.results[0]?.error?.message ?? "",
    /真实 agent_id/,
  );
  assert.match(
    resumed.result.details.results[0]?.error?.message ?? "",
    /mode=create|\{ mode: create, label, agent_type, model, thinking, prompt \}/,
  );
  assert.equal(counter.managerCalls, 0);
});

function createHistoricalAgent(
  records: RecordStore,
  root: string,
  id: string,
  ownerParentSessionId: string,
) {
  const record = records.sessions.createRecord({
    id,
    parentSessionId: ownerParentSessionId,
    label: `Original ${id}`,
    definition: {
      name: "coder",
      description: "coder",
      systemPrompt: `Snapshot for ${id}`,
      source: "project",
      filePath: `${id}.md`,
      ignoredDirectives: [],
    },
    model: "p/runtime-model",
    thinking: "low",
    cwd: root,
    projectTrusted: false,
  });
  const historical = createRun(record, "create", "original prompt");
  historical.status = "completed";
  record.runCount = 1;
  record.runs.push(historical);
  record.sessionFile = path.join(record.sessionDir, "child.jsonl");
  fs.writeFileSync(record.sessionFile, "{}\n");
  records.save(record);
  return record;
}

test("non-string task fields are removed before Pi coercion and rejected by schema before side effects", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-task-field-types-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const records = new RecordStore(
    new SessionStore(path.join(root, "sessions")),
  );
  const existing = createHistoricalAgent(
    records,
    root,
    "agent-existing",
    "parent",
  );
  const recordBefore = fs.readFileSync(existing.recordPath, "utf8");
  const sessionBefore = fs.readFileSync(existing.sessionFile!, "utf8");
  const { ctx, config } = mixedBatchContext(root, { count: 0 });
  let managerCalls = 0;
  const runtime = {
    pi: { appendEntry: () => {} },
    records,
    manager: {
      isAgentBusy: () => {
        managerCalls += 1;
        return false;
      },
      runBatch: async () => {
        managerCalls += 1;
        return [];
      },
    },
    getConfig: () => config,
    getConfigError: () => undefined,
    getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
    getModelPoolEntries: () => ({}),
  } as unknown as AgentToolRuntime;
  const tool = createAgentTool(runtime);
  const validCreate = {
    mode: "create",
    label: "Create",
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };
  const validResume = {
    mode: "resume",
    label: "Resume",
    resume: existing.id,
    prompt: "continue",
  };
  const invalidValues = [null, { invalid: true }, 42, true, ["value"]];
  const cases = [
    {
      valid: validCreate,
      fields: ["label", "agent_type", "prompt", "model", "thinking"],
    },
    { valid: validResume, fields: ["label", "resume", "prompt"] },
  ] as const;
  for (const { valid, fields } of cases) {
    for (const field of fields) {
      for (const invalidValue of invalidValues) {
        const arguments_ = {
          subagent_arr: [valid, { ...valid, [field]: invalidValue }],
        };
        const snapshot = structuredClone(arguments_);
        const prepared = tool.prepareArguments?.(arguments_) as unknown as {
          subagent_arr: Array<Record<string, unknown>>;
        };
        assert.equal(
          Object.hasOwn(prepared.subagent_arr[1]!, field),
          false,
          `${valid.mode}.${field}`,
        );
        assert.throws(
          () => validatePrepared(tool, prepared),
          /Validation failed/,
          `${valid.mode}.${field}`,
        );
        assertSchemaRejectedOutcome(
          await runRealToolCall(tool, arguments_, ctx),
        );
        assert.deepEqual(arguments_, snapshot);
      }
    }
  }
  assert.equal(managerCalls, 0);
  assert.deepEqual(
    records.all().map((record) => record.id),
    [existing.id],
  );
  assert.equal(fs.readFileSync(existing.recordPath, "utf8"), recordBefore);
  assert.equal(fs.readFileSync(existing.sessionFile!, "utf8"), sessionBefore);
});

function mixedBatchContext(root: string, confirmations: { count: number }) {
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  return {
    ctx: {
      cwd: root,
      sessionManager: {
        getSessionId: () => "parent",
        getSessionFile: () => undefined,
      },
      modelRegistry: { getAvailable: () => [model] },
      model,
      thinkingLevel: "low",
      scopedModels: [],
      hasUI: true,
      ui: {
        confirm: async () => {
          confirmations.count += 1;
          return true;
        },
      },
      isProjectTrusted: () => true,
    } as unknown as ExtensionToolContext,
    config: {
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 3,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: true,
      },
      subagentExtensions: [],
      paths: {},
    } as unknown as ConfigSnapshot,
  };
}

test("mixed batches run once and preserve input indices across resume clones and item failures", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-mixed-batch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const first = createHistoricalAgent(
      records,
      root,
      "agent-first",
      "another-parent",
    );
    const second = createHistoricalAgent(
      records,
      root,
      "agent-second",
      "another-parent",
    );
    const confirmations = { count: 0 };
    const { ctx, config } = mixedBatchContext(root, confirmations);
    const requests: ExecutionRequest[] = [];
    const updates: Array<{ mode: string; labels: string[] }> = [];
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        isAgentBusy: () => false,
        runBatch: async (batch: ExecutionRequest[]) => {
          managerCalls += 1;
          requests.push(...batch);
          for (const request of batch) {
            request.run.status = "running";
            request.onUpdate?.(request.run);
          }
          return batch.map((request) => {
            request.run.status = "completed";
            request.run.output = `completed: ${request.run.label}`;
            request.run.usage = {
              input: 10,
              output: 2,
              cacheRead: 1,
              cacheWrite: 0,
              totalTokens: 13,
              cost: {
                input: 0.1,
                output: 0.2,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0.3,
              },
            };
            return request.run;
          });
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({
        agents: new Map([
          [
            "coder",
            {
              name: "coder",
              description: "coder",
              systemPrompt: "coder",
              source: "project",
              filePath: "coder.md",
              ignoredDirectives: [],
            },
          ],
        ]),
        diagnostics: [],
      }),
      getModelPoolEntries: () => ({}),
    } as unknown as AgentToolRuntime;
    const tool = createAgentTool(runtime);
    const { result } = await prepareValidateAndExecute(
      tool,
      {
        subagent_arr: [
          {
            mode: "resume",
            label: "Resume first",
            resume: first.id,
            prompt: "continue first",
          },
          {
            mode: "create",
            label: "Create middle",
            agent_type: "coder",
            prompt: "new task",
            model: "p/runtime-model",
            thinking: "low",
          },
          {
            mode: "resume",
            label: "Missing history",
            resume: "agent-missing",
            prompt: "must fail independently",
          },
          {
            mode: "resume",
            label: "Resume second",
            resume: second.id,
            prompt: "continue second",
          },
        ],
      },
      ctx,
      (update: { details: { mode: string; results: AgentRun[] } }) =>
        updates.push({
          mode: update.details.mode,
          labels: update.details.results.map((run) => run.label),
        }),
    );
    assert.equal(managerCalls, 1);
    assert.equal(confirmations.count, 1);
    assert.deepEqual(
      requests.map((request) => request.run.kind),
      ["resume", "create", "resume"],
    );
    assert.deepEqual(
      requests.map((request) => request.run.label),
      ["Resume first", "Create middle", "Resume second"],
    );
    assert.deepEqual(
      requests.map((request) => request.run.runIndex),
      [2, 1, 2],
    );
    assert.ok(requests[0]?.forkFromSessionFile);
    assert.ok(requests[2]?.forkFromSessionFile);
    assert.notEqual(requests[0]?.record.id, first.id);
    assert.notEqual(requests[2]?.record.id, second.id);

    assert.equal(result.details.mode, "mixed");
    assert.deepEqual(
      result.details.results.map((run) => run.label),
      ["Resume first", "Create middle", "Missing history", "Resume second"],
    );
    assert.deepEqual(
      result.details.results.map((run) => run.kind),
      ["resume", "create", "resume", "resume"],
    );
    assert.deepEqual(
      result.details.results.map((run) => run.runIndex),
      [2, 1, 0, 2],
    );
    assert.deepEqual(
      result.details.results.map((run) => run.status),
      ["completed", "completed", "failed", "completed"],
    );
    assert.equal(result.details.results[0]?.agentId, requests[0]?.run.agentId);
    assert.equal(result.details.results[1]?.agentId, requests[1]?.run.agentId);
    assert.equal(result.details.results[2]?.error?.kind, "unknown_resume");
    assert.equal(result.details.results[3]?.agentId, requests[2]?.run.agentId);
    assert.notEqual(result.details.results[0]?.agentId, first.id);
    assert.notEqual(result.details.results[3]?.agentId, second.id);
    assert.equal(result.usage?.input, 30);
    assert.equal(result.usage?.output, 6);
    assert.ok(Math.abs((result.usage?.cost.total ?? 0) - 0.9) < 1e-12);
    assert.ok(updates.length > 0);
    for (const update of updates) {
      assert.equal(update.mode, "mixed");
      assert.deepEqual(update.labels, [
        "Resume first",
        "Create middle",
        "Missing history",
        "Resume second",
      ]);
    }
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("batched resumes reject a duplicate agent without blocking or cloning other resumes twice", async (t) => {
  const previousMarker = process.env[SUBAGENT_ENV];
  delete process.env[SUBAGENT_ENV];
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-duplicate-resume-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  try {
    const records = new RecordStore(
      new SessionStore(path.join(root, "sessions")),
    );
    const first = createHistoricalAgent(
      records,
      root,
      "agent-first",
      "another-parent",
    );
    const second = createHistoricalAgent(
      records,
      root,
      "agent-second",
      "another-parent",
    );
    const confirmations = { count: 0 };
    const { ctx, config } = mixedBatchContext(root, confirmations);
    const requests: ExecutionRequest[] = [];
    let managerCalls = 0;
    const runtime = {
      pi: { appendEntry: () => {} },
      records,
      manager: {
        isAgentBusy: () => false,
        runBatch: async (batch: ExecutionRequest[]) => {
          managerCalls += 1;
          requests.push(...batch);
          return batch.map((request) => {
            request.run.status = "completed";
            return request.run;
          });
        },
      },
      getConfig: () => config,
      getConfigError: () => undefined,
      getRegistry: () => ({ agents: new Map(), diagnostics: [] }),
      getModelPoolEntries: () => ({}),
    } as unknown as AgentToolRuntime;
    const result = await createAgentTool(runtime).execute(
      "duplicate-resume",
      {
        subagent_arr: [
          {
            mode: "resume",
            label: "Resume first",
            resume: first.id,
            prompt: "continue first",
          },
          {
            mode: "resume",
            label: "Resume second",
            resume: second.id,
            prompt: "continue second",
          },
          {
            mode: "resume",
            label: "Duplicate first",
            resume: first.id,
            prompt: "must not execute twice",
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(managerCalls, 1);
    assert.equal(confirmations.count, 1);
    assert.equal(requests.length, 2);
    assert.equal(new Set(requests.map((request) => request.record.id)).size, 2);
    assert.equal(records.all().length, 4);
    assert.equal(result.details.mode, "resume");
    assert.deepEqual(
      result.details.results.map((run) => run.label),
      ["Resume first", "Resume second", "Duplicate first"],
    );
    assert.deepEqual(
      result.details.results.map((run) => run.status),
      ["completed", "completed", "failed"],
    );
    assert.equal(result.details.results[2]?.error?.kind, "resume_busy");
    assert.match(
      result.details.results[2]?.error?.message ?? "",
      /重复 resume/,
    );
  } finally {
    if (previousMarker === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previousMarker;
  }
});

test("unknown_agent Available lists only enabled agents or none while disabled types still return agent_disabled", async (t) => {
  clearSubagentMarker(t);
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  let scopedAgents: string[] | undefined = ["coder"];
  let managerCalls = 0;
  const agentDef = (name: string) => ({
    name,
    description: name,
    systemPrompt: name,
    source: "user",
    filePath: `${name}.md`,
    ignoredDirectives: [],
  });
  const config = () =>
    ({
      version: 1,
      execution: {
        maxTasksPerCall: 8,
        maxConcurrency: 1,
        taskTimeoutSec: 10,
        agentScope: "user",
        confirmProjectAgents: false,
      },
      subagentExtensions: [],
      ...(scopedAgents !== undefined ? { scopedAgents } : {}),
      paths: {},
    }) as unknown as ConfigSnapshot;
  const runtime = {
    records: unusedRecords(),
    getConfig: config,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        ["coder", agentDef("coder")],
        ["explore", agentDef("explore")],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({}),
    manager: {
      runBatch: async () => {
        managerCalls += 1;
        return [];
      },
    },
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: process.cwd(),
    modelRegistry: { getAvailable: () => [model] },
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);
  const callCreate = async (agentType: string) => {
    const outcome = await runRealToolCall(
      tool,
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Inspect",
            agent_type: agentType,
            prompt: "inspect",
            model: "p/runtime-model",
            thinking: "low",
          },
        ],
      },
      ctx,
    );
    assert.equal(outcome.durationMs !== undefined, true);
    return outcome.result.details.results[0]?.error;
  };

  const scopedError = await callCreate("missing-type");
  assert.equal(scopedError?.kind, "unknown_agent");
  assert.match(scopedError?.message ?? "", /可用：coder$/);
  assert.doesNotMatch(scopedError?.message ?? "", /可用：[^\n]*explore/);
  assert.equal((await callCreate("explore"))?.kind, "agent_disabled");

  scopedAgents = [];
  const emptyError = await callCreate("missing-type");
  assert.equal(emptyError?.kind, "unknown_agent");
  assert.match(emptyError?.message ?? "", /可用：none$/);
  assert.equal((await callCreate("coder"))?.kind, "agent_disabled");

  scopedAgents = undefined;
  const allError = await callCreate("missing-type");
  assert.equal(allError?.kind, "unknown_agent");
  assert.match(allError?.message ?? "", /可用：coder, explore$/);
  assert.equal(managerCalls, 0);
});

test("create returns unsupported_thinking only when the model is available and in scope but lacks runtime thinking support", async (t) => {
  clearSubagentMarker(t);
  const alpha = {
    provider: "p",
    id: "alpha",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const beta = {
    provider: "p",
    id: "beta",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const alphaLowPool = {
    "alpha-low": {
      model: "p/alpha",
      thinking: "low",
      level: "M1",
      label: "alpha-low",
      tags: [],
      modalities: ["text"],
    } satisfies ModelPoolEntry,
  };
  let poolEntries: Record<string, ModelPoolEntry> = alphaLowPool;
  let scopedModels: Array<{ model: Model<Api> }> = [];
  let managerCalls = 0;
  const runtime = {
    records: unusedRecords(),
    getConfig: () =>
      ({
        version: 1,
        execution: {
          maxTasksPerCall: 8,
          maxConcurrency: 1,
          taskTimeoutSec: 10,
          agentScope: "user",
          confirmProjectAgents: false,
        },
        subagentExtensions: [],
        paths: {},
      }) as unknown as ConfigSnapshot,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        [
          "coder",
          {
            name: "coder",
            description: "coder",
            systemPrompt: "coder",
            source: "user",
            filePath: "coder.md",
            ignoredDirectives: [],
          },
        ],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => poolEntries,
    manager: {
      runBatch: async () => {
        managerCalls += 1;
        return [];
      },
    },
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: process.cwd(),
    modelRegistry: { getAvailable: () => [alpha, beta] },
    model: alpha,
    thinkingLevel: "low",
    get scopedModels() {
      return scopedModels;
    },
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);
  const check = async (
    model: string,
    thinking: string,
    kind: string,
    messagePattern?: RegExp,
  ) => {
    const outcome = await runRealToolCall(
      tool,
      {
        subagent_arr: [
          {
            mode: "create",
            label: "Model check",
            agent_type: "coder",
            prompt: "check",
            model,
            thinking,
          },
        ],
      },
      ctx,
    );
    assert.equal(
      outcome.durationMs !== undefined,
      true,
      "schema must accept these combinations",
    );
    const error = outcome.result.details.results[0]?.error;
    assert.equal(
      error?.kind,
      kind,
      `${model} + ${thinking}: ${error?.message}`,
    );
    if (messagePattern) assert.match(error?.message ?? "", messagePattern);
  };

  await check(
    "p/alpha",
    "xhigh",
    "unsupported_thinking",
    /p\/alpha 不支持 thinking=xhigh；Pi 支持：off, minimal, low, medium, high/,
  );
  await check("p/missing", "xhigh", "model_unavailable");
  scopedModels = [{ model: beta }];
  await check("p/alpha", "xhigh", "model_unavailable");
  scopedModels = [];
  await check("p/alpha", "high", "model_unavailable");

  poolEntries = {};
  await check("p/alpha", "xhigh", "unsupported_thinking");
  await check("p/alpha", "high", "model_unavailable");
  assert.equal(managerCalls, 0);
});

test("configured maxTasksPerCall below 8 still rejects oversized batches after schema validation", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const runtime = nonExecutingRuntime(counter);
  (
    runtime.getConfig() as { execution: { maxTasksPerCall: number } }
  ).execution.maxTasksPerCall = 2;
  const tool = createAgentTool(runtime);
  const arguments_ = {
    subagent_arr: [1, 2, 3].map((index) => ({
      mode: "create",
      label: `Task ${index}`,
      agent_type: "coder",
      prompt: "work",
      model: "p/runtime-model",
      thinking: "low",
    })),
  };
  const { result } = await prepareValidateAndExecute(
    tool,
    arguments_,
    {} as ExtensionToolContext,
  );
  assert.equal(result.details.results.length, 3);
  for (const run of result.details.results) {
    assert.equal(run.error?.kind, "invalid_request");
    assert.match(run.error?.message ?? "", /任务数必须在 1 到 2 之间/);
  }
  const outcome = await runRealToolCall(
    tool,
    arguments_,
    {} as ExtensionToolContext,
  );
  assert.equal(outcome.durationMs !== undefined, true);
  assert.equal(counter.managerCalls, 0);
});

test("Agent description stays a compact API reference within budget", async (t) => {
  clearSubagentMarker(t);
  const tool = createAgentTool(nonExecutingRuntime({ managerCalls: 0 }));
  const desc = tool.description;
  assert.ok(
    desc.length <= 1600,
    `description length ${desc.length} exceeds 1600`,
  );
  assert.ok(tool.promptSnippet);
  assert.equal(tool.promptSnippet!.includes("\n"), false);
  assert.match(tool.promptSnippet!, /只接受 subagent_arr/);
  assert.match(
    tool.promptSnippet!,
    /create=\{mode:create,label,agent_type,model,thinking,prompt\}/,
  );
  assert.match(
    tool.promptSnippet!,
    /resume=\{mode:resume,label,resume,prompt\}/,
  );

  assert.match(desc, /同一批工具调用执行/);
  assert.match(desc, /委派操作按顺序运行/);
  assert.match(desc, /单个列表/);
  assert.match(desc, /subagent_arr：必填数组，内部的每个对象都是一个委派操作/);
  assert.match(desc, /create对象 —— 由以下 6 个必填属性组成/);
  assert.match(desc, /resume对象 —— 由以下 4 个必填属性组成/);
  const fieldNames = (section: string) =>
    [...section.matchAll(/^\s+([a-z_]+):/gm)].map((match) => match[1]);
  const createSection = desc.slice(
    desc.indexOf("create对象 ——"),
    desc.indexOf("resume对象 ——"),
  );
  const resumeSection = desc.slice(
    desc.indexOf("resume对象 ——"),
    desc.indexOf("规则："),
  );
  assert.deepEqual(fieldNames(createSection), [
    "mode",
    "label",
    "agent_type",
    "model",
    "thinking",
    "prompt",
  ]);
  assert.deepEqual(fieldNames(resumeSection), [
    "mode",
    "label",
    "resume",
    "prompt",
  ]);
  assert.match(desc, /根据元素类型填写其自身的必填字段/);
  assert.match(desc, /resume 沿用已存在实例的 agent_type、model 与 thinking/);
  assert.match(desc, /绝不虚构 agent_id/);
  assert.match(desc, /"Validation failed" 表示没有任务运行/);
  assert.match(desc, /Received arguments/);
  assert.match(desc, /绝不原样重发/);
  assert.match(desc, /条目级预检失败只影响该条目；其他有效条目仍会运行/);
  assert.match(desc, /超过 max_tasks_per_call 配置的批次会被整体拒绝/);
  assert.doesNotMatch(
    desc,
    /prepareArguments|whitelist|FailureKind|running_mode|sharp_agents_runtime_models|Reviewer|\bReview\b/,
  );

  const shapeError = await prepareValidateAndExecute(
    tool,
    {
      subagent_arr: [
        {
          mode: "create",
          label: "bad\nlabel",
          agent_type: "coder",
          prompt: "work",
          model: "p/runtime-model",
          thinking: "low",
        },
      ],
    },
    {} as ExtensionToolContext,
  );
  assert.equal(
    shapeError.result.details.results[0]?.error?.kind,
    "invalid_request",
  );
  assert.match(
    shapeError.result.details.results[0]?.error?.message ?? "",
    /\{ mode: create, label, agent_type, model, thinking, prompt \}/,
  );

  const createExampleText = desc.match(/^create 示例：(\{.*\})$/m)?.[1];
  const resumeExampleText = desc.match(/^resume 示例：(\{.*\})$/m)?.[1];
  assert.ok(createExampleText && resumeExampleText);
  const createExample = JSON.parse(createExampleText) as AgentToolInput;
  const resumeExample = JSON.parse(resumeExampleText) as AgentToolInput;
  assert.deepEqual(Object.keys(createExample), ["subagent_arr"]);
  assert.deepEqual(Object.keys(resumeExample), ["subagent_arr"]);
  assert.deepEqual(Object.keys(createExample.subagent_arr[0]!), [
    "mode",
    "label",
    "agent_type",
    "model",
    "thinking",
    "prompt",
  ]);
  assert.deepEqual(Object.keys(resumeExample.subagent_arr[0]!), [
    "mode",
    "label",
    "resume",
    "prompt",
  ]);
  assert.doesNotThrow(() =>
    validateToolArguments(tool, {
      type: "toolCall",
      id: "ex-c",
      name: "Agent",
      arguments: createExample as never,
    }),
  );
  assert.doesNotThrow(() =>
    validateToolArguments(tool, {
      type: "toolCall",
      id: "ex-r",
      name: "Agent",
      arguments: resumeExample as never,
    }),
  );

  const items = AgentParams.properties.subagent_arr.items as unknown as {
    anyOf: Array<{
      required: string[];
      additionalProperties: boolean;
      properties: Record<
        string,
        {
          description?: string;
          minLength?: number;
          maxLength?: number;
          const?: string;
          enum?: string[];
        }
      >;
    }>;
  };
  const [createVariant, resumeVariant] = items.anyOf;
  assert.ok(createVariant && resumeVariant);
  const createProps = createVariant.properties;
  const resumeProps = resumeVariant.properties;
  assert.deepEqual(Object.keys(createProps), [
    "mode",
    "label",
    "agent_type",
    "model",
    "thinking",
    "prompt",
  ]);
  assert.deepEqual(createVariant.required, [
    "mode",
    "label",
    "agent_type",
    "model",
    "thinking",
    "prompt",
  ]);
  assert.deepEqual(Object.keys(resumeProps), [
    "mode",
    "label",
    "resume",
    "prompt",
  ]);
  assert.deepEqual(resumeVariant.required, [
    "mode",
    "label",
    "resume",
    "prompt",
  ]);
  assert.equal(createProps.mode?.const, "create");
  assert.equal(resumeProps.mode?.const, "resume");
  assert.equal(createVariant.additionalProperties, false);
  assert.equal(resumeVariant.additionalProperties, false);
  assert.deepEqual(
    createProps.label && {
      min: createProps.label.minLength,
      max: createProps.label.maxLength,
    },
    { min: 1, max: 80 },
  );
  assert.deepEqual(
    { min: resumeProps.label!.minLength, max: resumeProps.label!.maxLength },
    { min: 1, max: undefined },
  );
  assert.deepEqual(createProps.thinking?.enum, [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);

  for (const [name, prop] of [
    ...Object.entries(createProps),
    ...Object.entries(resumeProps),
  ]) {
    const text = prop.description ?? "";
    assert.ok(
      text.length > 0 && text.length <= 120,
      `${name} description length ${text.length}`,
    );
  }
  assert.match(createProps.mode?.description ?? "", /"create"/);
  assert.match(resumeProps.mode?.description ?? "", /"resume"/);
  assert.match(createProps.label?.description ?? "", /1-80/);
  assert.match(createProps.label?.description ?? "", /单行/);
  assert.doesNotMatch(createProps.label?.description ?? "", /本批次内唯一/);
  assert.match(resumeProps.label?.description ?? "", /1-80/);
  assert.doesNotMatch(resumeProps.label?.description ?? "", /本批次内唯一/);
  assert.match(
    createProps.agent_type?.description ?? "",
    /'## 当前启用的 Agent'/,
  );
  assert.match(createProps.model?.description ?? "", /provider\/modelId/);
  assert.match(
    createProps.model?.description ?? "",
    /'## 当前可用模型（委派候选）' 中某条记录/,
  );
  assert.match(createProps.thinking?.description ?? "", /同一条记录/);
  assert.match(createProps.thinking?.description ?? "", /thinking=/);
  assert.match(createProps.prompt?.description ?? "", /自包含/);
  assert.match(resumeProps.resume?.description ?? "", /真实 agent_id/);
  assert.match(resumeProps.resume?.description ?? "", /绝不虚构 ID/);
  assert.match(resumeProps.prompt?.description ?? "", /自动沿用/);

  const arrayDescription =
    (AgentParams.properties.subagent_arr as unknown as { description?: string })
      .description ?? "";
  assert.match(arrayDescription, /1-8/);
  assert.match(arrayDescription, /有序/);
  assert.match(arrayDescription, /可混合/);
  assert.match(arrayDescription, /并发池/);
  assert.match(arrayDescription, /一次调用是一个批次/);
  assert.doesNotMatch(
    arrayDescription,
    /clean|whitelist|before execute|schema failure/i,
  );

  assert.deepEqual(AgentParams.required, ["subagent_arr"]);
  assert.equal(
    (AgentParams as { additionalProperties?: boolean }).additionalProperties,
    false,
  );
  const array = AgentParams.properties.subagent_arr as unknown as {
    minItems: number;
    maxItems: number;
  };
  assert.deepEqual([array.minItems, array.maxItems], [1, 8]);
});

test("unknown_agent, agent_disabled, and resume_unavailable recovery hints reach model-visible content without running invalid items", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-tool-recovery-content-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const records = new RecordStore(
    new SessionStore(path.join(root, "sessions")),
  );
  const existing = createHistoricalAgent(
    records,
    root,
    "agent-existing",
    "parent",
  );
  let scopedAgents: string[] | undefined = ["reviewer", "coder"];
  let managerCalls = 0;
  const executedBatchSizes: number[] = [];
  const agentDef = (name: string) => ({
    name,
    description: name,
    systemPrompt: name,
    source: "user",
    filePath: `${name}.md`,
    ignoredDirectives: [],
  });
  const runtime = {
    pi: { appendEntry: () => {} },
    records,
    manager: {
      isAgentBusy: () => false,
      runBatch: async (batch: ExecutionRequest[]) => {
        managerCalls += 1;
        executedBatchSizes.push(batch.length);
        for (const request of batch) request.run.status = "completed";
        return batch.map((request) => request.run);
      },
    },
    getConfig: () =>
      ({
        version: 1,
        execution: {
          maxTasksPerCall: 8,
          maxConcurrency: 2,
          taskTimeoutSec: 10,
          agentScope: "user",
          confirmProjectAgents: false,
        },
        scopedAgents,
        subagentExtensions: [],
        paths: {},
      }) as unknown as ConfigSnapshot,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        ["reviewer", agentDef("reviewer")],
        ["explore", agentDef("explore")],
        ["coder", agentDef("coder")],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({
      "runtime-model-low": {
        model: "p/runtime-model",
        thinking: "low",
        level: "M1",
        label: "runtime-model-low",
        tags: [],
        modalities: ["text"],
      } satisfies ModelPoolEntry,
    }),
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [model] },
    model,
    thinkingLevel: "low",
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);

  const mixed = await tool.execute(
    "recovery-mixed",
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Unknown type",
          agent_type: "missing-type",
          prompt: "inspect",
          model: "p/runtime-model",
          thinking: "low",
        },
        {
          mode: "create",
          label: "Disabled type",
          agent_type: "explore",
          prompt: "inspect",
          model: "p/runtime-model",
          thinking: "low",
        },
        {
          mode: "create",
          label: "Valid type",
          agent_type: "coder",
          prompt: "inspect",
          model: "p/runtime-model",
          thinking: "low",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.deepEqual(
    mixed.details.results.map((run) => run.error?.kind),
    ["unknown_agent", "agent_disabled", undefined],
  );
  assert.deepEqual(
    mixed.details.results.map((run) => run.status),
    ["failed", "failed", "completed"],
  );
  assert.equal(managerCalls, 1);
  assert.deepEqual(executedBatchSizes, [1]);

  const unknownRun = mixed.details.results[0]!;
  assert.match(
    unknownRun.error?.message ?? "",
    /请从当前 '## 当前启用的 Agent' 目录中选择一个确切已启用的 agent_type/,
  );
  assert.match(unknownRun.error?.message ?? "", /可用：coder, reviewer$/);
  const unknownBlock = textOf(mixed).split("\n\n---\n\n")[0]!;
  assert.match(unknownBlock, /unknown_agent: /);
  assert.match(
    unknownBlock,
    /请从当前 '## 当前启用的 Agent' 目录中选择一个确切已启用的 agent_type/,
  );
  assert.match(unknownBlock, /可用：coder, reviewer\n*$/);
  assert.doesNotMatch(unknownBlock, /可用：[^\n]*explore/);

  const disabledCreate = mixed.details.results[1]!;
  for (const text of [
    disabledCreate.error?.message ?? "",
    textOf(mixed).split("\n\n---\n\n")[1]!,
  ]) {
    assert.match(text, /agent_type explore 在当前会话中已禁用/);
    assert.match(text, /'## 当前启用的 Agent'/);
    assert.match(text, /scoped_agents\.enabled/);
    assert.match(text, /\/reload/);
    assert.match(text, /会取消所有活动与排队任务/);
    assert.doesNotMatch(text, /\/scoped-agents/);
  }

  scopedAgents = ["reviewer"];
  const disabledResume = await tool.execute(
    "recovery-resume-disabled",
    {
      subagent_arr: [
        {
          mode: "resume",
          label: "Resume disabled type",
          resume: existing.id,
          prompt: "continue",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    disabledResume.details.results[0]?.error?.kind,
    "agent_disabled",
  );
  assert.match(textOf(disabledResume), /agent_type coder 在当前会话中已禁用/);
  assert.match(textOf(disabledResume), /\/reload 会取消所有活动与排队任务/);
  assert.doesNotMatch(textOf(disabledResume), /\/scoped-agents/);

  scopedAgents = undefined;
  fs.rmSync(existing.sessionFile!, { force: true });
  const unavailableResume = await tool.execute(
    "recovery-resume-unavailable",
    {
      subagent_arr: [
        {
          mode: "resume",
          label: "Resume missing session",
          resume: existing.id,
          prompt: "continue",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    unavailableResume.details.results[0]?.error?.kind,
    "resume_unavailable",
  );
  for (const text of [
    unavailableResume.details.results[0]?.error?.message ?? "",
    textOf(unavailableResume),
  ]) {
    assert.match(text, /持久化子会话缺失/);
    assert.match(text, /携带自包含 handoff 完整发起 mode=create/);
    assert.match(text, /绝不虚构 resume ID/);
  }
  assert.equal(managerCalls, 1);
});

test("timeout runs return resume-first recovery guidance while provider errors do not", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-tool-timeout-recovery-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const records = new RecordStore(
    new SessionStore(path.join(root, "sessions")),
  );
  const agentDef = (name: string) => ({
    name,
    description: name,
    systemPrompt: name,
    source: "user",
    filePath: `${name}.md`,
    ignoredDirectives: [],
  });
  const runtime = {
    pi: { appendEntry: () => {} },
    records,
    manager: {
      isAgentBusy: () => false,
      runBatch: async (batch: ExecutionRequest[]) => {
        for (const request of batch) {
          request.run.sessionFile = path.join(
            root,
            "sessions",
            `${request.run.agentId}.jsonl`,
          );
          if (request.run.label === "Timed out task") {
            request.run.status = "failed";
            request.run.error = {
              kind: "timeout",
              message: "Subagent timed out after 900 seconds",
            };
          } else {
            request.run.status = "failed";
            request.run.error = {
              kind: "provider_error",
              message: "provider failed",
            };
          }
        }
        return batch.map((request) => request.run);
      },
    },
    getConfig: () =>
      ({
        version: 1,
        execution: {
          maxTasksPerCall: 8,
          maxConcurrency: 2,
          taskTimeoutSec: 900,
          agentScope: "user",
          confirmProjectAgents: false,
        },
        subagentExtensions: [],
        paths: {},
      }) as unknown as ConfigSnapshot,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([["coder", agentDef("coder")]]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({
      "runtime-model-low": {
        model: "p/runtime-model",
        thinking: "low",
        level: "M1",
        label: "runtime-model-low",
        tags: [],
        modalities: ["text"],
      } satisfies ModelPoolEntry,
    }),
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [model] },
    model,
    thinkingLevel: "low",
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);
  const result = await tool.execute(
    "timeout-recovery",
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Timed out task",
          agent_type: "coder",
          prompt: "work",
          model: "p/runtime-model",
          thinking: "low",
        },
        {
          mode: "create",
          label: "Provider error task",
          agent_type: "coder",
          prompt: "work",
          model: "p/runtime-model",
          thinking: "low",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  const [timeoutRun, providerRun] = result.details.results;
  assert.equal(timeoutRun?.error?.kind, "timeout");
  assert.equal(providerRun?.error?.kind, "provider_error");
  const [timeoutBlock, providerBlock] = textOf(result).split("\n\n---\n\n");
  assert.ok(timeoutRun?.agentId, "timeout run must carry a real agent_id");
  assert.ok(timeoutBlock!.includes(`agent_id: ${timeoutRun!.agentId}`));
  assert.match(timeoutBlock!, /timeout: Subagent timed out after 900 seconds/);
  assert.match(timeoutBlock!, /恢复：/);
  assert.match(timeoutBlock!, /优先使用 mode=resume/);
  assert.match(timeoutBlock!, /上面显示的真实 agent_id/);
  assert.match(timeoutBlock!, /不会绕过超时/);
  assert.match(timeoutBlock!, /绝不自动重试/);
  assert.match(providerBlock!, /provider_error: provider failed/);
  assert.doesNotMatch(providerBlock!, /恢复：/);
  assert.doesNotMatch(providerBlock!, /mode=resume/);
  assert.doesNotMatch(providerBlock!, /完整 handoff/);
});

test("create and resume model preflight errors emit branch-specific recovery hints in result content", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-tool-model-recovery-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const otherModel = {
    provider: "p",
    id: "other-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const records = new RecordStore(
    new SessionStore(path.join(root, "sessions")),
  );
  const existing = createHistoricalAgent(
    records,
    root,
    "agent-existing",
    "parent",
  );
  let scopedModels: Array<{ model: Model<Api> }> = [];
  let availableModels: Model<Api>[] = [model, otherModel];
  let managerCalls = 0;
  const runtime = {
    pi: { appendEntry: () => {} },
    records,
    manager: {
      isAgentBusy: () => false,
      runBatch: async () => {
        managerCalls += 1;
        return [];
      },
    },
    getConfig: () =>
      ({
        version: 1,
        execution: {
          maxTasksPerCall: 8,
          maxConcurrency: 1,
          taskTimeoutSec: 10,
          agentScope: "user",
          confirmProjectAgents: false,
        },
        subagentExtensions: [],
        paths: {},
      }) as unknown as ConfigSnapshot,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        [
          "coder",
          {
            name: "coder",
            description: "coder",
            systemPrompt: "coder",
            source: "user",
            filePath: "coder.md",
            ignoredDirectives: [],
          },
        ],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({
      "runtime-model-low": {
        model: "p/runtime-model",
        thinking: "low",
        level: "M1",
        label: "runtime-model-low",
        tags: [],
        modalities: ["text"],
      } satisfies ModelPoolEntry,
    }),
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => availableModels },
    model,
    thinkingLevel: "low",
    get scopedModels() {
      return scopedModels;
    },
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);

  const createUnavailable = await tool.execute(
    "create-model-unavailable",
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Create unavailable model",
          agent_type: "coder",
          prompt: "work",
          model: "p/runtime-model",
          thinking: "high",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    createUnavailable.details.results[0]?.error?.kind,
    "model_unavailable",
  );
  for (const text of [
    createUnavailable.details.results[0]?.error?.message ?? "",
    textOf(createUnavailable),
  ]) {
    assert.match(text, /不是可用的已配置组合/);
    assert.match(
      text,
      /从当前 '## 当前可用模型（委派候选）' 目录中的同一条记录复制 model 与 thinking：model 必须等于该记录的 model= 值，thinking 必须等于该记录的 thinking= 值/,
    );
  }

  const createThinking = await tool.execute(
    "create-thinking-unsupported",
    {
      subagent_arr: [
        {
          mode: "create",
          label: "Create unsupported thinking",
          agent_type: "coder",
          prompt: "work",
          model: "p/runtime-model",
          thinking: "xhigh",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    createThinking.details.results[0]?.error?.kind,
    "unsupported_thinking",
  );
  assert.match(
    textOf(createThinking),
    /p\/runtime-model 不支持 thinking=xhigh；Pi 支持：/,
  );
  assert.match(textOf(createThinking), /'## 当前可用模型（委派候选）'/);

  scopedModels = [{ model: otherModel }];
  const resumeUnavailable = await tool.execute(
    "resume-model-unavailable",
    {
      subagent_arr: [
        {
          mode: "resume",
          label: "Resume out of scope model",
          resume: existing.id,
          prompt: "continue",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  const resumeUnavailableError = resumeUnavailable.details.results[0]?.error;
  assert.equal(resumeUnavailableError?.kind, "model_unavailable");
  assert.match(
    resumeUnavailableError?.message ?? "",
    /不在 scoped models 范围内：p\/runtime-model/,
  );
  assert.doesNotMatch(
    resumeUnavailableError?.message ?? "",
    /从当前 '## 当前可用模型（委派候选）' 目录中的同一条记录复制/,
  );
  for (const text of [
    resumeUnavailableError?.message ?? "",
    textOf(resumeUnavailable),
  ]) {
    assert.match(text, /resume 沿用原 model 与 thinking，不能覆盖/);
    assert.match(text, /运行时模型可用性或 scoped models 变化/);
    assert.match(
      text,
      /携带自包含 handoff 和当前目录中的可用模型完整发起 mode=create/,
    );
  }

  scopedModels = [];
  availableModels = [{ ...model, reasoning: false } as Model<Api>, otherModel];
  const resumeThinking = await tool.execute(
    "resume-thinking-unsupported",
    {
      subagent_arr: [
        {
          mode: "resume",
          label: "Resume unsupported thinking",
          resume: existing.id,
          prompt: "continue",
        },
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(
    resumeThinking.details.results[0]?.error?.kind,
    "unsupported_thinking",
  );
  assert.match(textOf(resumeThinking), /不支持 thinking=low/);
  assert.match(
    textOf(resumeThinking),
    /resume 沿用原 model 与 thinking，不能覆盖/,
  );
  assert.doesNotMatch(
    textOf(resumeThinking),
    /从当前 '## 当前可用模型（委派候选）' 目录中的同一条记录复制/,
  );
  assert.equal(managerCalls, 0);
});

test("schema stage still rejects running_mode and raw over-80 create labels natively without execute", async (t) => {
  clearSubagentMarker(t);
  const counter = { managerCalls: 0 };
  const tool = createAgentTool(nonExecutingRuntime(counter));
  const baseCreate = {
    mode: "create",
    label: "Create",
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };
  for (const badTask of [
    {
      label: "No mode",
      agent_type: "coder",
      prompt: "work",
      model: "p/runtime-model",
      thinking: "low",
      resume: "agent-existing",
      running_mode: "create",
    },
    { ...baseCreate, running_mode: "create", mode: "Create" },
    { ...baseCreate, label: "x".repeat(81) },
  ]) {
    const outcome = await runRealToolCall(
      tool,
      { subagent_arr: [badTask] },
      {} as ExtensionToolContext,
    );
    assertSchemaRejectedOutcome(outcome);
  }
  assert.equal(counter.managerCalls, 0);
});

test("prepare-to-schema-to-execute alignment: legal-mode item extras are dropped while top-level or uncleaned extras fail schema", async (t) => {
  clearSubagentMarker(t);
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-tool-prepare-schema-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const model = {
    provider: "p",
    id: "runtime-model",
    input: ["text"],
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
  const records = new RecordStore(
    new SessionStore(path.join(root, "sessions")),
  );
  let managerCalls = 0;
  const runtime = {
    pi: { appendEntry: () => {} },
    records,
    manager: {
      isAgentBusy: () => false,
      runBatch: async (batch: ExecutionRequest[]) => {
        managerCalls += 1;
        for (const request of batch) request.run.status = "completed";
        return batch.map((request) => request.run);
      },
    },
    getConfig: () =>
      ({
        version: 1,
        execution: {
          maxTasksPerCall: 8,
          maxConcurrency: 2,
          taskTimeoutSec: 10,
          agentScope: "user",
          confirmProjectAgents: false,
        },
        subagentExtensions: [],
        paths: {},
      }) as unknown as ConfigSnapshot,
    getConfigError: () => undefined,
    getRegistry: () => ({
      agents: new Map([
        [
          "coder",
          {
            name: "coder",
            description: "coder",
            systemPrompt: "coder",
            source: "user",
            filePath: "coder.md",
            ignoredDirectives: [],
          },
        ],
      ]),
      diagnostics: [],
    }),
    getModelPoolEntries: () => ({
      "runtime-model-low": {
        model: "p/runtime-model",
        thinking: "low",
        level: "M1",
        label: "runtime-model-low",
        tags: [],
        modalities: ["text"],
      } satisfies ModelPoolEntry,
    }),
  } as unknown as AgentToolRuntime;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "parent",
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [model] },
    model,
    thinkingLevel: "low",
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionToolContext;
  const tool = createAgentTool(runtime);
  const validCreate = {
    mode: "create",
    label: "Clean create",
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };

  const extraItemFields = {
    subagent_arr: [
      {
        ...validCreate,
        label: "Create with extras",
        resume: "agent-should-drop",
        extra_unknown: "drop me",
      },
      {
        mode: "resume",
        label: "Resume with extras",
        resume: "agent-missing",
        prompt: "continue",
        agent_type: "reviewer",
        model: "ignored/model",
        thinking: "high",
        extra_unknown: 123,
      },
    ],
  };
  const snapshot = structuredClone(extraItemFields);
  const prepared = prepareAgentArguments(extraItemFields);
  assert.deepEqual(prepared.subagent_arr, [
    validCreateWithLabel("Create with extras"),
    {
      mode: "resume",
      label: "Resume with extras",
      resume: "agent-missing",
      prompt: "continue",
    },
  ]);
  assert.doesNotThrow(() => validatePrepared(tool, prepared));
  assert.deepEqual(
    extraItemFields,
    snapshot,
    "prepare must not mutate caller input",
  );
  const acceptedOutcome = await runRealToolCall(tool, extraItemFields, ctx);
  assert.notEqual(
    acceptedOutcome.durationMs,
    undefined,
    "legal-mode item extras must not trigger schema rejection",
  );
  assert.doesNotMatch(
    textOf(acceptedOutcome.result),
    /Validation failed for tool "Agent"/,
  );
  assert.deepEqual(
    acceptedOutcome.result.details.results.map((run: AgentRun) => run.status),
    ["completed", "failed"],
  );
  assert.equal(
    acceptedOutcome.result.details.results[1]?.error?.kind,
    "unknown_resume",
  );
  assert.equal(
    managerCalls,
    1,
    "valid create item still executes manager after cleaning extras",
  );

  const rejectedBatches: unknown[] = [
    {
      subagent_arr: [validCreate],
      extra_top: "top-level extras survive prepare",
    },
    { subagent_arr: [validCreate], resume: "agent-top-level" },
    {
      subagent_arr: [
        {
          mode: "other",
          label: "Bad mode with extras",
          resume: "agent-1",
          extra_item: "uncleaned",
        },
      ],
    },
    { subagent_arr: [{ ...validCreate, label: 123 }] },
    { subagent_arr: [{ ...validCreate, prompt: "" }] },
  ];
  for (const arguments_ of rejectedBatches) {
    const outcome = await runRealToolCall(tool, arguments_, ctx);
    assertSchemaRejectedOutcome(outcome);
    assert.equal(
      managerCalls,
      1,
      `manager must not run for schema-rejected call: ${JSON.stringify(arguments_)}`,
    );
  }
  for (const topLevelExtra of ["extra_top", "resume"]) {
    const raw =
      topLevelExtra === "extra_top" ? rejectedBatches[0] : rejectedBatches[1];
    const afterPrepare = prepareAgentArguments(raw) as unknown as Record<
      string,
      unknown
    >;
    assert.equal(
      Object.hasOwn(afterPrepare, topLevelExtra),
      true,
      "top-level extra keys are not stripped by item whitelist",
    );
  }
  const uncleanedInvalidMode = prepareAgentArguments(
    rejectedBatches[2],
  ) as unknown as { subagent_arr: Array<Record<string, unknown>> };
  assert.equal(uncleanedInvalidMode.subagent_arr[0]?.extra_item, "uncleaned");
});

function validCreateWithLabel(label: string) {
  return {
    mode: "create",
    label,
    agent_type: "coder",
    prompt: "work",
    model: "p/runtime-model",
    thinking: "low",
  };
}
