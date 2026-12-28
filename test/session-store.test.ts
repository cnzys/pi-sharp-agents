import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { SUBAGENT_DELEGATION_NOTICE } from "../src/constants.ts";
import { newAgentId, SessionStore } from "../src/session-store.ts";
import { createRun } from "../src/run-record.ts";
import type { AgentDefinition } from "../src/types.ts";

const temporaryDirectories: string[] = [];
function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-agents-store-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

const definition: AgentDefinition = {
  name: "coder",
  description: "test coder",
  tools: ["read", "bash"],
  systemPrompt: "immutable prompt",
  source: "user",
  filePath: "/agents/coder.md",
  ignoredDirectives: [],
};

test("agent IDs satisfy Pi session ID constraints and differ", () => {
  const first = newAgentId(1_700_000_000_000);
  const second = newAgentId(1_700_000_000_000);
  assert.match(first, /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
  assert.notEqual(first, second);
});

test("create, reload and clone preserve the immutable agent snapshot", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "implement",
    definition,
    model: "provider/model",
    thinking: "low",
    contextWindow: 128000,
    cwd: process.cwd(),
    projectTrusted: false,
  });
  assert.equal(record.runCount, 0);
  assert.equal(
    fs.readFileSync(record.snapshotPath, "utf8"),
    `immutable prompt\n\n${SUBAGENT_DELEGATION_NOTICE}`,
  );
  const loaded = store.loadRecord(record.recordPath);
  assert.deepEqual(loaded.agentSnapshot.tools, ["read", "bash"]);
  assert.equal(loaded.contextWindow, 128000);
  assert.equal(loaded.label, "implement");

  const clone = store.cloneForParent(loaded, "parent-two", "/parent/two.jsonl");
  assert.notEqual(clone.id, loaded.id);
  assert.equal(clone.sourceAgentId, loaded.id);
  assert.equal(clone.ownerParentSessionId, "parent-two");
  assert.equal(clone.snapshotPath.includes(loaded.id), false);
  assert.equal(
    fs.readFileSync(clone.snapshotPath, "utf8"),
    `immutable prompt\n\n${SUBAGENT_DELEGATION_NOTICE}`,
  );
  assert.notEqual(clone.recordPath, loaded.recordPath);
  assert.equal(fs.existsSync(loaded.recordPath), true);
});

test("child snapshots remove delegation tools and include the no-nested-delegation notice", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "no-nested",
    definition: {
      ...definition,
      tools: [
        "read",
        "Agent",
        "subagent",
        "SubagentWorkflow",
        "steer_subagent",
        "send_subagent_message",
      ],
    },
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  assert.deepEqual(record.agentSnapshot.tools, ["read"]);
  assert.match(record.agentSnapshot.systemPrompt, /禁止继续委派/);
  assert.equal(
    fs.readFileSync(record.snapshotPath, "utf8"),
    record.agentSnapshot.systemPrompt,
  );

  const clone = store.cloneForParent(record, "parent-two");
  assert.deepEqual(clone.agentSnapshot.tools, ["read"]);
  assert.match(clone.agentSnapshot.systemPrompt, /禁止继续委派/);
});

test("legacy records are normalized before same-parent resume", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "legacy",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  record.agentSnapshot.systemPrompt = "immutable prompt";
  record.agentSnapshot.tools = ["read", "Agent", "subagent"];
  fs.writeFileSync(record.snapshotPath, "immutable prompt");
  store.saveRecord(record);

  store.ensureSubagentRestrictions(record);
  assert.deepEqual(record.agentSnapshot.tools, ["read"]);
  assert.match(record.agentSnapshot.systemPrompt, /禁止继续委派/);
  assert.equal(
    fs.readFileSync(record.snapshotPath, "utf8"),
    record.agentSnapshot.systemPrompt,
  );
  assert.deepEqual(store.loadRecord(record.recordPath).agentSnapshot.tools, [
    "read",
  ]);

  store.ensureSubagentRestrictions(record);
  assert.equal(
    record.agentSnapshot.systemPrompt.match(/# 重要限制：禁止继续委派/g)
      ?.length,
    1,
  );
});

test("failed normalization restores memory and prompt snapshot before retry", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "legacy-failure",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  record.agentSnapshot.systemPrompt = "immutable prompt";
  record.agentSnapshot.tools = ["read", "Agent"];
  fs.writeFileSync(record.snapshotPath, "immutable prompt");
  store.saveRecord(record);

  const saveRecord = store.saveRecord.bind(store);
  let failSave = true;
  store.saveRecord = (target) => {
    if (failSave) {
      failSave = false;
      throw new Error("simulated record save failure");
    }
    saveRecord(target);
  };
  assert.throws(
    () => store.ensureSubagentRestrictions(record),
    /simulated record save failure/,
  );
  assert.equal(record.agentSnapshot.systemPrompt, "immutable prompt");
  assert.deepEqual(record.agentSnapshot.tools, ["read", "Agent"]);
  assert.equal(
    fs.readFileSync(record.snapshotPath, "utf8"),
    "immutable prompt",
  );

  store.ensureSubagentRestrictions(record);
  assert.deepEqual(record.agentSnapshot.tools, ["read"]);
  assert.match(record.agentSnapshot.systemPrompt, /禁止继续委派/);
  assert.equal(
    fs.readFileSync(record.snapshotPath, "utf8"),
    record.agentSnapshot.systemPrompt,
  );
});

test("legacy aid records migrate to label on load", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "implement",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const legacy = JSON.parse(
    fs.readFileSync(record.recordPath, "utf8"),
  ) as Record<string, unknown>;
  legacy.aid = legacy.label;
  delete legacy.label;
  legacy.runs = [{ aid: "implement" }];
  fs.writeFileSync(record.recordPath, `${JSON.stringify(legacy, null, 2)}\n`);

  const loaded = store.loadRecord(record.recordPath);
  assert.equal(loaded.label, "implement");
  assert.equal("aid" in loaded, false);
  assert.equal(loaded.runs[0]?.label, "implement");
  assert.equal("aid" in loaded.runs[0]!, false);
  const resumed = createRun(loaded, "resume", "continue", "new resume title");
  assert.equal(resumed.label, "new resume title");
  assert.equal(loaded.label, "implement");
  assert.equal(loaded.runs[0]?.label, "implement");
  store.saveRecord(loaded);
  const persisted = JSON.parse(
    fs.readFileSync(record.recordPath, "utf8"),
  ) as Record<string, unknown>;
  assert.equal(persisted.label, "implement");
  assert.equal(
    (persisted.runs as Array<{ label: string }>)[0]?.label,
    "implement",
  );
  assert.equal("aid" in persisted, false);
});

test("saveRecord persists raw run output and clones write independent output files", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "persist-output",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const output =
    '# 方案标题 UNIQUE_MARKDOWN_BODY_7F3A\n\n- `code` 与 "quoted" 文本\n末行无换行';
  const run = createRun(record, "create", "plan");
  run.runIndex = 1;
  run.status = "completed";
  run.output = output;
  run.outputPath = path.join("stale", "wrong.md");
  record.runs.push(run);
  record.runCount = 1;
  store.saveRecord(record);

  const expectedPath = path.join(record.sessionDir, "runs", "run-1-output.md");
  assert.equal(run.outputPath, expectedPath);
  assert.equal(run.output, output);
  assert.deepEqual(fs.readFileSync(expectedPath), Buffer.from(output, "utf8"));
  const rawRecord = fs.readFileSync(record.recordPath, "utf8");
  assert.equal(rawRecord.includes("UNIQUE_MARKDOWN_BODY_7F3A"), false);
  const persistedRun = (
    JSON.parse(rawRecord) as { runs: Array<Record<string, unknown>> }
  ).runs[0]!;
  assert.equal("output" in persistedRun, false);
  assert.equal(persistedRun.outputPath, expectedPath);
  const loaded = store.loadRecord(record.recordPath).runs[0]!;
  assert.equal(loaded.outputPath, expectedPath);
  assert.equal(loaded.output, output);

  const clone = store.cloneForParent(record, "parent-two");
  const cloneOutputPath = path.join(
    clone.sessionDir,
    "runs",
    "run-1-output.md",
  );
  assert.equal(clone.runs[0]?.outputPath, cloneOutputPath);
  assert.notEqual(cloneOutputPath, expectedPath);
  assert.deepEqual(
    fs.readFileSync(cloneOutputPath),
    Buffer.from(output, "utf8"),
  );
  assert.equal(record.runs[0]?.outputPath, expectedPath);
  assert.equal(
    store.loadRecord(record.recordPath).runs[0]?.outputPath,
    expectedPath,
  );
});

test("saveRecord omits outputPath and file for empty run output", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "empty-output",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const run = createRun(record, "create", "empty");
  run.outputPath = path.join(record.sessionDir, "runs", "stale.md");
  record.runs.push(run);
  record.runCount = 1;
  store.saveRecord(record);

  assert.equal("outputPath" in run, false);
  const outputPath = path.join(record.sessionDir, "runs", "run-1-output.md");
  assert.equal(fs.existsSync(outputPath), false);
  const loaded = store.loadRecord(record.recordPath).runs[0]!;
  assert.equal(loaded.outputPath, undefined);
  assert.equal(loaded.output, "");
});

test("saveRecord skips unchanged output files, updates changed output, and tolerates missing files on load", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "reuse-output-file",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const run = createRun(record, "create", "plan");
  run.output = "initial output body";
  record.runs.push(run);
  record.runCount = 1;
  store.saveRecord(record);

  const outputPath = path.join(record.sessionDir, "runs", "run-1-output.md");
  const past = new Date(1_700_000_000_000);
  fs.utimesSync(outputPath, past, past);
  const unchangedMtime = fs.statSync(outputPath).mtimeMs;
  store.saveRecord(record);
  assert.equal(fs.statSync(outputPath).mtimeMs, unchangedMtime);

  run.output = "updated output body";
  store.saveRecord(record);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "updated output body");
  assert.notEqual(fs.statSync(outputPath).mtimeMs, unchangedMtime);

  fs.unlinkSync(outputPath);
  const loaded = store.loadRecord(record.recordPath);
  assert.equal(loaded.runs[0]?.output, "");
});

test("saveRecord skips reading unchanged output and rewrites the file after it is deleted", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "cached-output",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const output = "cached output body";
  const run = createRun(record, "create", "plan");
  run.output = output;
  record.runs.push(run);
  record.runCount = 1;
  store.saveRecord(record);

  const outputPath = path.join(record.sessionDir, "runs", "run-1-output.md");
  assert.equal(run.outputPath, outputPath);
  assert.equal(fs.readFileSync(outputPath, "utf8"), output);

  fs.unlinkSync(outputPath);
  store.saveRecord(record);
  assert.equal(run.outputPath, outputPath);
  assert.equal(fs.existsSync(outputPath), true);
  assert.equal(fs.readFileSync(outputPath, "utf8"), output);
});

test("loadRecord preserves inline output from legacy records", () => {
  const store = new SessionStore(temporaryDirectory());
  const record = store.createRecord({
    parentSessionId: "parent-one",
    label: "legacy-inline-output",
    definition,
    model: "provider/model",
    thinking: "low",
    cwd: process.cwd(),
    projectTrusted: false,
  });
  const run = createRun(record, "create", "legacy");
  run.output = "legacy output";
  record.runs.push(run);
  store.saveRecord(record);

  const legacyOutput = "legacy 全文\n`inline` content";
  const persisted = JSON.parse(fs.readFileSync(record.recordPath, "utf8")) as {
    runs: Array<Record<string, unknown>>;
  };
  const persistedRun = persisted.runs[0]!;
  delete persistedRun.outputPath;
  persistedRun.output = legacyOutput;
  fs.writeFileSync(
    record.recordPath,
    `${JSON.stringify(persisted, null, 2)}\n`,
  );

  assert.equal(
    store.loadRecord(record.recordPath).runs[0]?.output,
    legacyOutput,
  );
});

test("record loading rejects paths outside the private storage root", () => {
  const root = temporaryDirectory();
  const store = new SessionStore(root);
  const outside = path.join(temporaryDirectory(), "record.json");
  fs.writeFileSync(outside, "{}");
  assert.throws(() => store.loadRecord(outside), /存储根之外/);
});
