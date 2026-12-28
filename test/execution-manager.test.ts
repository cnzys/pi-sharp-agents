import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { ExecutionManager } from "../src/execution-manager.ts";
import { RecordStore } from "../src/record-store.ts";
import { createRun } from "../src/run-record.ts";
import { SessionStore } from "../src/session-store.ts";
import type {
  AgentDefinition,
  AgentRecord,
  AgentRun,
  ExecutionRequest,
  ProcessExecutor,
} from "../src/types.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const definition: AgentDefinition = {
  name: "explore",
  description: "test",
  tools: ["read"],
  systemPrompt: "prompt",
  source: "built-in",
  filePath: "built-in",
  ignoredDirectives: [],
};

function setup() {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-agents-manager-"),
  );
  directories.push(directory);
  const sessions = new SessionStore(directory);
  const records = new RecordStore(sessions);
  const record = sessions.createRecord({
    parentSessionId: "parent",
    label: "task",
    definition,
    model: "provider/model",
    thinking: "off",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  return { records, record };
}

function request(record: AgentRecord): ExecutionRequest {
  return {
    record,
    run: createRun(record, "create", "test"),
    prompt: "test",
    extensions: [],
    timeoutSec: 30,
  };
}

class ControlledExecutor implements ProcessExecutor {
  active = 0;
  maxActive = 0;
  pending = new Map<string, (run: AgentRun) => void>();

  async execute(
    execution: ExecutionRequest,
    signal?: AbortSignal,
  ): Promise<AgentRun> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    return new Promise<AgentRun>((resolve) => {
      const finish = (run: AgentRun) => {
        this.active--;
        this.pending.delete(run.agentId);
        run.metrics.executionMs = 5;
        run.finishedAt = new Date().toISOString();
        resolve(run);
      };
      this.pending.set(execution.run.agentId, finish);
      signal?.addEventListener(
        "abort",
        () => {
          execution.run.status = "aborted";
          execution.run.error = { kind: "aborted", message: "cancelled" };
          finish(execution.run);
        },
        { once: true },
      );
    });
  }

  finish(record: AgentRecord): void {
    const run = record.runs.at(-1);
    if (!run) throw new Error("missing run");
    run.status = "completed";
    run.output = "done";
    this.pending.get(run.agentId)?.(run);
  }

  async cancel(): Promise<void> {}
  async cancelAll(): Promise<void> {}
  activeCount(): number {
    return this.active;
  }
}

test("the manager enforces one global limit across independent calls", async () => {
  const { records, record } = setup();
  const other = records.sessions.createRecord({
    parentSessionId: "parent",
    label: "other",
    definition,
    model: "provider/model",
    thinking: "off",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const executor = new ControlledExecutor();
  const manager = new ExecutionManager(executor, records, 1);
  const first = manager.runBatch([request(record)]);
  const second = manager.runBatch([request(other)]);
  assert.equal(executor.active, 1);
  executor.finish(record);
  await first;
  assert.equal(executor.active, 1);
  executor.finish(other);
  await second;
  assert.equal(executor.maxActive, 1);
  assert.equal(manager.activeCount(), 0);
});

test("a running agent rejects a concurrent resume", async () => {
  const { records, record } = setup();
  const executor = new ControlledExecutor();
  const manager = new ExecutionManager(executor, records, 2);
  const first = manager.runBatch([request(record)]);
  const busy = await manager.runBatch([request(record)]);
  assert.equal(busy[0]?.error?.kind, "resume_busy");
  executor.finish(record);
  await first;
});

test("cancelling a call aborts queued work without affecting other calls", async () => {
  const { records, record } = setup();
  const other = records.sessions.createRecord({
    parentSessionId: "parent",
    label: "other",
    definition,
    model: "provider/model",
    thinking: "off",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const executor = new ControlledExecutor();
  const manager = new ExecutionManager(executor, records, 1);
  const controller = new AbortController();
  const cancelled = manager.runBatch(
    [request(record), request(other)],
    controller.signal,
  );
  controller.abort();
  const results = await cancelled;
  assert.deepEqual(
    results.map((run) => run.status),
    ["aborted", "aborted"],
  );
  assert.equal(executor.active, 0);
  assert.equal(manager.queuedCount(), 0);
});
