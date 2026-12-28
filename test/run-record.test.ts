import assert from "node:assert/strict";
import { test } from "node:test";
import { OUTPUT_MAX_BYTES } from "../src/constants.ts";
import {
  aggregateUsage,
  createFailureRun,
  createRun,
  formatRunForModel,
} from "../src/run-record.ts";
import type { Usage } from "@earendil-works/pi-ai";
import type { AgentRecord } from "../src/types.ts";

function usage(output: number, totalTokens: number): Usage {
  return {
    input: 10,
    output,
    cacheRead: 5,
    cacheWrite: 2,
    totalTokens,
    cost: {
      input: 0.1,
      output: 0.2,
      cacheRead: 0.01,
      cacheWrite: 0.02,
      total: 0.33,
    },
  };
}

test("usage aggregation does not substitute context snapshots for per-run consumption", () => {
  const first = createFailureRun(
    {
      kind: "create",
      label: "a",
      agentType: "coder",
      model: "p/m",
      thinking: "off",
      prompt: "a",
    },
    "unknown_failure",
    "x",
  );
  const second = { ...first, runIndex: 2 };
  first.usage = usage(10, 100);
  second.usage = usage(20, 180);
  const total = aggregateUsage([first, second]);
  assert.equal(total?.output, 30);
  assert.equal(total?.totalTokens, 280);
  assert.equal(total?.cost.total, 0.66);
});

test("createRun uses the supplied run label without changing the record title", () => {
  const record = {
    id: "agent-one",
    label: "Original title",
    runCount: 1,
    agentType: "coder",
    requestedModel: "provider/model",
    requestedThinking: "low",
  } as AgentRecord;
  const run = createRun(record, "resume", "continue", "New resume title");
  assert.equal(run.label, "New resume title");
  assert.equal(run.runIndex, 2);
  assert.equal(record.label, "Original title");
  assert.match(formatRunForModel(run), /^### New resume title · queued$/m);
});

test("formatRunForModel includes output_file only when persisted output exists", () => {
  const record = {
    id: "agent-one",
    label: "plan",
    agentType: "explore",
    requestedModel: "provider/model",
    requestedThinking: "low",
    runCount: 0,
  } as AgentRecord;
  const run = createRun(record, "create", "plan");
  run.status = "completed";
  run.output = "complete plan";
  assert.doesNotMatch(formatRunForModel(run), /output_file:/);

  run.outputPath = "/tmp/agent/runs/run-1-output.md";
  assert.match(
    formatRunForModel(run),
    /output_file: \/tmp\/agent\/runs\/run-1-output\.md/,
  );

  run.output = "x".repeat(60 * 1024);
  const outputPath = "/tmp/agent/runs/run-1-output.md";
  const diagnosticPath = "/tmp/agent/diagnostics/run-1.log";

  run.diagnosticPath = diagnosticPath;
  const both = formatRunForModel(run);
  assert.match(both, /\[输出已截断。/);
  assert.match(both, /output_file: \/tmp\/agent\/runs\/run-1-output\.md/);
  assert.ok(both.includes(`完整输出文件：${outputPath}`));
  assert.ok(both.includes(`诊断：${diagnosticPath}`));
  assert.doesNotMatch(both, /完整输出已保留在运行记录中/);
  assert.ok(Buffer.byteLength(both, "utf8") <= OUTPUT_MAX_BYTES);

  delete run.diagnosticPath;
  const onlyOutput = formatRunForModel(run);
  assert.match(onlyOutput, /\[输出已截断。/);
  assert.ok(onlyOutput.includes(`完整输出文件：${outputPath}`));
  assert.doesNotMatch(onlyOutput, /诊断：/);
  assert.doesNotMatch(onlyOutput, /完整输出已保留在运行记录中/);
  assert.ok(Buffer.byteLength(onlyOutput, "utf8") <= OUTPUT_MAX_BYTES);

  delete run.outputPath;
  run.diagnosticPath = diagnosticPath;
  const onlyDiagnostic = formatRunForModel(run);
  assert.match(onlyDiagnostic, /\[输出已截断。/);
  assert.doesNotMatch(onlyDiagnostic, /output_file:/);
  assert.doesNotMatch(onlyDiagnostic, /完整输出文件：/);
  assert.ok(onlyDiagnostic.includes(`诊断：${diagnosticPath}`));
  assert.doesNotMatch(onlyDiagnostic, /完整输出已保留在运行记录中/);
  assert.ok(Buffer.byteLength(onlyDiagnostic, "utf8") <= OUTPUT_MAX_BYTES);

  delete run.diagnosticPath;
  const neither = formatRunForModel(run);
  assert.match(neither, /\[输出已截断。/);
  assert.doesNotMatch(neither, /output_file:/);
  assert.doesNotMatch(neither, /完整输出文件：/);
  assert.doesNotMatch(neither, /诊断：/);
  assert.match(neither, /完整输出已保留在运行记录中。/);
  assert.ok(Buffer.byteLength(neither, "utf8") <= OUTPUT_MAX_BYTES);
});

test("failure formatting keeps the error before partial output", () => {
  const value = createFailureRun(
    {
      kind: "create",
      label: "a",
      agentType: "coder",
      model: "p/m",
      thinking: "off",
      prompt: "a",
    },
    "provider_error",
    "provider failed",
  );
  value.output = "partial answer";
  const formatted = formatRunForModel(value);
  assert.ok(
    formatted.indexOf("provider_error") < formatted.indexOf("partial answer"),
  );
  assert.match(formatted, /agent_type: coder/);
});

function timeoutRun(options: { sessionFile?: string; agentId?: string } = {}) {
  const value = createFailureRun(
    {
      kind: "create",
      label: "long task",
      agentType: "coder",
      model: "p/m",
      thinking: "off",
      prompt: "a",
    },
    "timeout",
    "Subagent timed out after 900 seconds",
  );
  value.agentId = options.agentId ?? "agent-abc";
  if (options.sessionFile) value.sessionFile = options.sessionFile;
  return value;
}

test("timeout with a persisted session emits resume-first recovery guidance before partial output", () => {
  const value = timeoutRun({ sessionFile: "/tmp/sessions/agent-abc.jsonl" });
  value.error!.diagnosticPath = "/tmp/agent-abc/runs/run-1.log";
  value.error!.stderr = "provider warning";
  value.output = "partial answer";
  const formatted = formatRunForModel(value);

  assert.match(formatted, /agent_id: agent-abc/);
  assert.match(formatted, /timeout: Subagent timed out after 900 seconds/);
  assert.match(formatted, /diagnostics: \/tmp\/agent-abc\/runs\/run-1\.log/);
  assert.match(formatted, /stderr:\nprovider warning/);
  assert.match(formatted, /恢复：/);
  assert.match(formatted, /优先使用 mode=resume/);
  assert.match(formatted, /上面显示的真实 agent_id/);
  assert.match(formatted, /一个新 label/);
  assert.match(formatted, /自包含 prompt/);
  assert.match(formatted, /已有上下文、部分结果和文件改动/);
  assert.match(formatted, /不会绕过超时/);
  assert.match(formatted, /绝不自动重试/);
  assert.match(formatted, /不是模型能力不足的证据/);
  assert.match(formatted, /resume_unavailable/);
  assert.match(formatted, /携带完整 handoff 发起 mode=create/);
  assert.match(formatted, /绝不虚构 agent_id/);
  assert.match(formatted, /部分输出：\npartial answer/);
  assert.ok(formatted.indexOf("恢复：") < formatted.indexOf("部分输出："));
  assert.ok(formatted.indexOf("timeout:") < formatted.indexOf("恢复："));
  assert.ok(Buffer.byteLength(formatted, "utf8") <= OUTPUT_MAX_BYTES);
});

test("timeout recovery guidance survives a long partial output", () => {
  const value = timeoutRun({ sessionFile: "/tmp/sessions/agent-abc.jsonl" });
  value.output = `start of partial ${"x".repeat(60 * 1024)}`;
  const formatted = formatRunForModel(value);
  assert.match(formatted, /恢复：/);
  assert.match(formatted, /优先使用 mode=resume/);
  assert.match(formatted, /部分输出：/);
  assert.ok(formatted.indexOf("恢复：") < formatted.indexOf("部分输出："));
  assert.ok(Buffer.byteLength(formatted, "utf8") <= OUTPUT_MAX_BYTES);
});

test("timeout without a persisted session never promises resume", () => {
  const cases = [
    { value: timeoutRun(), label: "missing session file" },
    {
      value: timeoutRun({
        sessionFile: "/tmp/sessions/agent-abc.jsonl",
        agentId: "",
      }),
      label: "session file without a real agent_id",
    },
  ];
  for (const { value, label } of cases) {
    value.output = "partial answer";
    const formatted = formatRunForModel(value);
    assert.match(formatted, /恢复：/, label);
    assert.match(
      formatted,
      /没有可 resume 的持久化子会话（缺少会话文件或真实 agent_id）/,
    );
    assert.match(formatted, /无法 resume/);
    assert.match(formatted, /携带完整 handoff 发起 mode=create/);
    assert.match(formatted, /本次运行已产出的部分结果、证据和文件改动/);
    assert.match(formatted, /绝不虚构 agent_id/);
    assert.match(formatted, /不是模型能力不足的证据/);
    assert.doesNotMatch(formatted, /优先使用 mode=resume/);
    assert.doesNotMatch(formatted, /上面显示的真实 agent_id/);
    assert.doesNotMatch(formatted, /本次运行可以 resume/);
    assert.doesNotMatch(formatted, /No persistent child session file exists/);
    assert.doesNotMatch(formatted, /\babove\b/);
    assert.ok(formatted.indexOf("恢复：") < formatted.indexOf("部分输出："));
  }
});

test("non-timeout failures never emit timeout recovery guidance", () => {
  for (const kind of [
    "provider_error",
    "aborted",
    "output_limit",
    "resume_unavailable",
    "spawn_failed",
    "unknown_failure",
  ] as const) {
    const value = createFailureRun(
      {
        kind: "create",
        label: "a",
        agentType: "coder",
        model: "p/m",
        thinking: "off",
        prompt: "a",
      },
      kind,
      "failed",
    );
    value.agentId = "agent-abc";
    value.sessionFile = "/tmp/sessions/agent-abc.jsonl";
    value.error!.diagnosticPath = "/tmp/agent-abc/runs/run-1.log";
    value.error!.stderr = "provider warning";
    value.output = "partial answer";
    const formatted = formatRunForModel(value);
    assert.doesNotMatch(
      formatted,
      /恢复：/,
      `${kind} must not emit recovery guidance`,
    );
    assert.doesNotMatch(
      formatted,
      /mode=resume/,
      `${kind} must not suggest resume`,
    );
    assert.doesNotMatch(formatted, /complete handoff/);
    assert.match(formatted, new RegExp(`${kind}: failed`));
    assert.match(formatted, /diagnostics: \/tmp\/agent-abc\/runs\/run-1\.log/);
    assert.match(formatted, /stderr:\nprovider warning/);
    assert.match(formatted, /部分输出：\npartial answer/);
  }
});
