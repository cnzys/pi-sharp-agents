import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type ExtensionAPI,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../src/agents.ts";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import { ExecutionManager } from "../src/execution-manager.ts";
import { PiProcessExecutor } from "../src/process-executor.ts";
import { RecordStore } from "../src/record-store.ts";
import { SessionStore } from "../src/session-store.ts";
import { createAgentTool } from "../src/tool.ts";
import type { ModelPoolEntry } from "../src/types.ts";
import { faux } from "./fixtures/faux-provider.ts";

const RUN_REAL_PI = process.env.SHARP_AGENTS_REAL_PI_TESTS !== "0";

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

test(
  "real Pi child: create, resume, and use only the exact main-model fallback for empty model_pool",
  { skip: !RUN_REAL_PI, timeout: 120_000 },
  async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "sharp-agents-real-pi-"),
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousChildMarker = process.env.PI_SHARP_AGENTS_SUBAGENT;
    const previousScript = process.argv[1];
    let manager: ExecutionManager | undefined;
    try {
      const agentDir = path.join(root, "agent");
      const cwd = path.join(root, "workspace");
      const parentSessionDir = path.join(root, "parent-sessions");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      const fixturePath = fileURLToPath(
        new URL("./fixtures/faux-provider.ts", import.meta.url),
      );
      const extensions = [fixturePath];
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        `${JSON.stringify({ extensions }, null, 2)}\n`,
      );
      const paths = getConfigPaths(cwd, agentDir);
      fs.mkdirSync(path.dirname(paths.userConfig), { recursive: true });
      const writeSubagentConfig = (allowed: string[]) => {
        fs.writeFileSync(
          paths.userConfig,
          `[subagent]\nextensions = [${allowed.map((entry) => JSON.stringify(entry)).join(", ")}]\n`,
        );
      };
      writeSubagentConfig(extensions);
      fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "agents", "marker.md"),
        "---\nname: marker\ndescription: marker test agent\ntools: read\n---\n\nUNIQUE_AGENT_ADDENDUM\n",
      );
      const calibrationFile = path.join(
        agentDir,
        "sharp-agents",
        "calibrate",
        "model-a.toml",
      );
      fs.mkdirSync(path.dirname(calibrationFile), { recursive: true });
      fs.writeFileSync(
        calibrationFile,
        "common = \"SUBAGENT_COMMON_V1\"\nsubagent = '''SUBAGENT_CALIBRATION_V1'''\nmain = '''MAIN_CALIBRATION'''\n",
      );
      process.env.PI_CODING_AGENT_DIR = agentDir;
      delete process.env.PI_SHARP_AGENTS_SUBAGENT;
      const packageEntry = fileURLToPath(
        import.meta.resolve("@earendil-works/pi-coding-agent"),
      );
      process.argv[1] = path.join(
        path.dirname(packageEntry),
        "bundle",
        "cli.js",
      );

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: null,
        refreshOnCreate: false,
      });
      const models = new ModelRegistry(runtime);
      models.registerProvider(faux.provider);
      // 原生 provider 启动时先有同步目录，认证快照是异步的。
      // 等待与 Pi 启动相同的刷新。
      await models.refresh({ allowNetwork: false });
      assert.ok(
        models
          .getAvailable()
          .some(
            (model) =>
              model.provider === "sharp-test" && model.id === "model-a",
          ),
      );

      let config = loadConfiguration(cwd, { agentDir }).snapshot;
      assert.ok(config);
      assert.deepEqual(config.subagentExtensions, extensions);
      const registry = discoverAgents(config, { projectTrusted: false });
      const configuredModelPoolEntries: Record<string, ModelPoolEntry> = {
        "model-a-low": {
          model: "sharp-test/model-a",
          thinking: "low",
          level: "M1",
          label: "model-a-low",
          tags: [],
          modalities: ["text"],
        },
      };
      let activeRegistry = registry;
      const sessions = new SessionStore(paths.storageRoot);
      const records = new RecordStore(sessions);
      const parent = SessionManager.create(cwd, parentSessionDir, {
        id: "parent-test",
      });
      parent.appendMessage({
        role: "user",
        content: "parent conversation",
        timestamp: Date.now(),
      });
      const parentFile = parent.getSessionFile();
      assert.ok(parentFile);
      const fakePi = {
        appendEntry: (customType: string, data?: unknown) => {
          parent.appendCustomEntry(customType, data);
        },
      } as unknown as ExtensionAPI;
      const ctx = {
        cwd,
        sessionManager: parent,
        modelRegistry: models,
        scopedModels: [],
        hasUI: false,
        isProjectTrusted: () => false,
        ui: { confirm: async () => false },
      } as unknown as ExtensionToolContext;
      manager = new ExecutionManager(new PiProcessExecutor(), records, 2);
      const tool = createAgentTool({
        pi: fakePi,
        records,
        manager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => configuredModelPoolEntries,
      });

      const created = await tool.execute(
        "create-call",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Remember ALPHA",
              agent_type: "marker",
              prompt: "Remember ALPHA and answer with the local marker.",
              model: "sharp-test/model-a",
              thinking: "low",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(
        created.details.results[0]?.status,
        "completed",
        textOf(created),
      );
      assert.equal(created.details.results[0]?.label, "Remember ALPHA");
      assert.match(textOf(created), /users=1/);
      assert.match(textOf(created), /UNIQUE_AGENT_ADDENDUM/);
      assert.doesNotMatch(textOf(created), /MAIN_CALIBRATION/);
      assert.match(textOf(created), /SUBAGENT_CALIBRATION_V1/);
      assert.match(textOf(created), /SUBAGENT_COMMON_V1/);
      const agentId = created.details.results[0]?.agentId;
      assert.ok(agentId);
      const persistedRecord = records.get(agentId);
      assert.equal(persistedRecord?.label, "Remember ALPHA");
      assert.ok(
        persistedRecord?.sessionFile &&
          fs.existsSync(persistedRecord.sessionFile),
      );

      fs.writeFileSync(
        calibrationFile,
        'common = "SUBAGENT_COMMON_V2"\nsubagent = ""\nmain = "MAIN_CALIBRATION"\n',
      );
      config = loadConfiguration(cwd, { agentDir }).snapshot;
      assert.ok(config);
      assert.deepEqual(config.subagentExtensions, [fixturePath]);
      fs.writeFileSync(
        path.join(agentDir, "agents", "marker.md"),
        "---\nname: marker\ndescription: changed marker agent\ntools: read\n---\n\nCHANGED_AGENT_DEFINITION\n",
      );
      activeRegistry = discoverAgents(config, { projectTrusted: false });

      const reopened = SessionManager.open(parentFile, parentSessionDir, cwd);
      const reopenedRecords = new RecordStore(sessions);
      const reopenedCtx = {
        ...ctx,
        sessionManager: reopened,
      } as ExtensionToolContext;
      reopenedRecords.rebuild(reopenedCtx);
      assert.ok(reopenedRecords.get(agentId));
      const reopenedPi = {
        appendEntry: (customType: string, data?: unknown) => {
          reopened.appendCustomEntry(customType, data);
        },
      } as unknown as ExtensionAPI;
      manager = new ExecutionManager(
        new PiProcessExecutor(),
        reopenedRecords,
        2,
      );
      const resumedTool = createAgentTool({
        pi: reopenedPi,
        records: reopenedRecords,
        manager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => configuredModelPoolEntries,
      });
      const resumed = await resumedTool.execute(
        "resume-call",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Continue and report the current user-message count.",
              label: "Report resumed message count",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      const resumeRun = resumed.details.results[0];
      assert.equal(resumeRun?.status, "completed", textOf(resumed));
      assert.equal(resumeRun?.agentId, agentId);
      assert.equal(resumeRun?.runIndex, 2);
      assert.equal(resumeRun?.label, "Report resumed message count");
      assert.equal(
        resumeRun?.prompt,
        "Continue and report the current user-message count.",
      );
      assert.equal(reopenedRecords.get(agentId)?.label, "Remember ALPHA");
      assert.match(resumeRun?.output ?? "", /users=2/);
      assert.doesNotMatch(resumeRun?.output ?? "", /users=1/);
      assert.match(resumeRun?.output ?? "", /UNIQUE_AGENT_ADDENDUM/);
      assert.match(resumeRun?.output ?? "", /SUBAGENT_COMMON_V2/);
      assert.doesNotMatch(resumeRun?.output ?? "", /MAIN_CALIBRATION/);
      assert.doesNotMatch(resumeRun?.output ?? "", /SUBAGENT_CALIBRATION/);
      assert.ok(resumed.usage && resumed.usage.output > 0);

      fs.writeFileSync(calibrationFile, 'subagent = "  "\ncommon = "  "\n');
      const third = await resumedTool.execute(
        "third-resume-call",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Continue once more after the calibration change.",
              label: "Verify calibration reset",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      const thirdRun = third.details.results[0];
      assert.equal(thirdRun?.status, "completed", textOf(third));
      assert.equal(thirdRun?.runIndex, 3);
      assert.equal(thirdRun?.label, "Verify calibration reset");
      assert.equal(
        thirdRun?.prompt,
        "Continue once more after the calibration change.",
      );
      assert.equal(reopenedRecords.get(agentId)?.label, "Remember ALPHA");
      assert.deepEqual(
        reopenedRecords.get(agentId)?.runs.map((run) => run.label),
        [
          "Remember ALPHA",
          "Report resumed message count",
          "Verify calibration reset",
        ],
      );
      assert.match(third.details.results[0]?.output ?? "", /users=3/);
      assert.match(
        third.details.results[0]?.output ?? "",
        /UNIQUE_AGENT_ADDENDUM/,
      );
      assert.doesNotMatch(
        third.details.results[0]?.output ?? "",
        /SUBAGENT_CALIBRATION/,
      );
      assert.doesNotMatch(
        third.details.results[0]?.output ?? "",
        /MAIN_CALIBRATION/,
      );
      assert.doesNotMatch(
        third.details.results[0]?.output ?? "",
        /SUBAGENT_COMMON_V2/,
      );

      const originalSessionFile = reopenedRecords.get(agentId)?.sessionFile;
      assert.ok(originalSessionFile);
      const originalSessionBeforeFork = fs.readFileSync(
        originalSessionFile,
        "utf8",
      );
      const forkedParent = SessionManager.forkFrom(
        parentFile,
        cwd,
        path.join(root, "forked-parent-sessions"),
        { id: "parent-fork" },
      );
      const forkedRecords = new RecordStore(sessions);
      const forkedCtx = {
        ...reopenedCtx,
        sessionManager: forkedParent,
      } as ExtensionToolContext;
      forkedRecords.rebuild(forkedCtx);
      const forkedPi = {
        appendEntry: (customType: string, data?: unknown) => {
          forkedParent.appendCustomEntry(customType, data);
        },
      } as unknown as ExtensionAPI;
      manager = new ExecutionManager(new PiProcessExecutor(), forkedRecords, 2);
      const forkedTool = createAgentTool({
        pi: forkedPi,
        records: forkedRecords,
        manager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => configuredModelPoolEntries,
      });
      const branched = await forkedTool.execute(
        "fork-resume-call",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Continue independently on the forked parent branch.",
              label: "Continue forked branch",
            },
          ],
        },
        undefined,
        undefined,
        forkedCtx,
      );
      const branchedRun = branched.details.results[0];
      assert.equal(branchedRun?.status, "completed", textOf(branched));
      assert.ok(branchedRun?.agentId && branchedRun.agentId !== agentId);
      assert.equal(branchedRun?.runIndex, 4);
      assert.equal(branchedRun?.label, "Continue forked branch");
      assert.equal(
        branchedRun?.prompt,
        "Continue independently on the forked parent branch.",
      );
      assert.match(branchedRun?.output ?? "", /users=4/);
      const clonedRecord = forkedRecords.get(branchedRun.agentId);
      assert.equal(clonedRecord?.label, "Remember ALPHA");
      assert.deepEqual(
        clonedRecord?.runs.map((run) => run.label),
        [
          "Remember ALPHA",
          "Report resumed message count",
          "Verify calibration reset",
          "Continue forked branch",
        ],
      );
      assert.equal(clonedRecord?.sourceAgentId, agentId);
      assert.equal(clonedRecord?.ownerParentSessionId, "parent-fork");
      assert.ok(
        clonedRecord?.sessionFile &&
          clonedRecord.sessionFile !== originalSessionFile,
      );
      assert.equal(
        fs.readFileSync(originalSessionFile, "utf8"),
        originalSessionBeforeFork,
      );
      assert.equal(reopenedRecords.get(agentId)?.runCount, 3);

      const mixed = await resumedTool.execute(
        "mixed-parallel-call",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Complete valid task",
              agent_type: "marker",
              prompt: "Complete the valid side of the parallel call.",
              model: "sharp-test/model-a",
              thinking: "low",
            },
            {
              mode: "create",
              label: "Reject missing model",
              agent_type: "explore",
              prompt: "This must not start.",
              model: "sharp-test/missing",
              thinking: "low",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      assert.equal(
        mixed.details.results[0]?.status,
        "completed",
        textOf(mixed),
      );
      assert.match(
        mixed.details.results[0]?.output ?? "",
        /CHANGED_AGENT_DEFINITION/,
      );
      assert.equal(mixed.details.results[1]?.status, "failed");
      assert.equal(mixed.details.results[1]?.error?.kind, "model_unavailable");

      const validationManager = new ExecutionManager(
        new PiProcessExecutor(),
        reopenedRecords,
        2,
      );
      const disabledTool = createAgentTool({
        pi: reopenedPi,
        records: reopenedRecords,
        manager: validationManager,
        getConfig: () => ({ ...config, scopedAgents: [] }),
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => configuredModelPoolEntries,
      });
      const disabledCreate = await disabledTool.execute(
        "disabled-create",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Disabled agent task",
              agent_type: "marker",
              prompt: "Do not start",
              model: "sharp-test/model-a",
              thinking: "low",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      assert.equal(
        disabledCreate.details.results[0]?.error?.kind,
        "agent_disabled",
      );
      const disabledResume = await disabledTool.execute(
        "disabled-resume",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Do not bypass the disabled type",
              label: "Reject disabled resume",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      assert.equal(
        disabledResume.details.results[0]?.error?.kind,
        "agent_disabled",
      );
      assert.equal(reopenedRecords.get(agentId)?.runCount, 3);

      const outOfScopeCtx = {
        ...reopenedCtx,
        scopedModels: [
          { model: { ...faux.models[0], provider: "other", id: "other" } },
        ],
      } as ExtensionToolContext;
      const scopedTool = createAgentTool({
        pi: reopenedPi,
        records: reopenedRecords,
        manager: validationManager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => ({}),
      });
      const outOfScope = await scopedTool.execute(
        "out-of-scope-resume",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Do not bypass scoped models",
              label: "Reject out-of-scope resume",
            },
          ],
        },
        undefined,
        undefined,
        outOfScopeCtx,
      );
      assert.equal(
        outOfScope.details.results[0]?.error?.kind,
        "model_unavailable",
      );
      assert.equal(validationManager.activeCount(), 0);

      const changedModelPoolEntry: ModelPoolEntry = {
        model: "sharp-test/model-a",
        thinking: "high",
        modalities: ["text"],
        level: "M2",
        label: "model-a-high",
        tags: [],
        // 这份变更后的配置不得重写已有的 resume 快照。
      };
      const modelPoolTool = createAgentTool({
        pi: reopenedPi,
        records: reopenedRecords,
        manager: validationManager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => ({ "model-a-high": changedModelPoolEntry }),
      });
      const resumedWithChangedModelPoolEntry = await modelPoolTool.execute(
        "changed-model-pool-resume",
        {
          subagent_arr: [
            {
              mode: "resume",
              resume: agentId,
              prompt: "Continue with the immutable original thinking snapshot.",
              label: "Verify immutable thinking",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      assert.equal(
        resumedWithChangedModelPoolEntry.details.results[0]?.status,
        "completed",
        textOf(resumedWithChangedModelPoolEntry),
      );
      assert.equal(
        resumedWithChangedModelPoolEntry.details.results[0]?.runIndex,
        4,
      );
      assert.equal(
        resumedWithChangedModelPoolEntry.details.results[0]?.requestedThinking,
        "low",
      );
      assert.equal(
        resumedWithChangedModelPoolEntry.details.results[0]?.label,
        "Verify immutable thinking",
      );
      assert.match(
        resumedWithChangedModelPoolEntry.details.results[0]?.output ?? "",
        /users=4/,
      );

      const mainModel = models
        .getAvailable()
        .find(
          (candidate) =>
            candidate.provider === "sharp-test" && candidate.id === "model-a",
        );
      assert.ok(mainModel);
      const fallbackTool = createAgentTool({
        pi: reopenedPi,
        records: reopenedRecords,
        manager: validationManager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => activeRegistry,
        getModelPoolEntries: () => ({}),
      });
      const fallbackCtx = {
        ...reopenedCtx,
        model: mainModel,
        thinkingLevel: "low",
      } as ExtensionToolContext;
      const fallbackCreated = await fallbackTool.execute(
        "empty-model-pool-main-fallback",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Execute main fallback",
              agent_type: "marker",
              prompt: "Execute the exact main Agent fallback combination.",
              model: "sharp-test/model-a",
              thinking: "low",
            },
          ],
        },
        undefined,
        undefined,
        fallbackCtx,
      );
      assert.equal(
        fallbackCreated.details.results[0]?.status,
        "completed",
        textOf(fallbackCreated),
      );
      const recordCountAfterFallback = reopenedRecords.all().length;
      const differentThinking = await fallbackTool.execute(
        "empty-model-pool-reject-different-thinking",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Reject different thinking",
              agent_type: "marker",
              prompt: "This combination must not execute.",
              model: "sharp-test/model-a",
              thinking: "high",
            },
          ],
        },
        undefined,
        undefined,
        fallbackCtx,
      );
      assert.equal(
        differentThinking.details.results[0]?.error?.kind,
        "model_unavailable",
      );
      assert.equal(reopenedRecords.all().length, recordCountAfterFallback);

      const mixedBatch = await resumedTool.execute(
        "real-mixed-create-resume-batch",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Create alongside resume",
              agent_type: "marker",
              prompt: "Run as the new side of a mixed create and resume batch.",
              model: "sharp-test/model-a",
              thinking: "low",
            },
            {
              mode: "resume",
              label: "Resume alongside create",
              resume: agentId,
              prompt:
                "Continue as the resume side of a mixed create and resume batch.",
            },
          ],
        },
        undefined,
        undefined,
        reopenedCtx,
      );
      assert.equal(mixedBatch.details.mode, "mixed");
      assert.deepEqual(
        mixedBatch.details.results.map((run) => run.kind),
        ["create", "resume"],
      );
      assert.deepEqual(
        mixedBatch.details.results.map((run) => run.label),
        ["Create alongside resume", "Resume alongside create"],
      );
      assert.deepEqual(
        mixedBatch.details.results.map((run) => run.runIndex),
        [1, 5],
      );
      assert.equal(
        mixedBatch.details.results[0]?.status,
        "completed",
        textOf(mixedBatch),
      );
      assert.equal(
        mixedBatch.details.results[1]?.status,
        "completed",
        textOf(mixedBatch),
      );
      assert.match(mixedBatch.details.results[1]?.output ?? "", /users=5/);
      assert.ok(mixedBatch.usage && mixedBatch.usage.output > 0);
      assert.equal(reopenedRecords.get(agentId)?.runCount, 5);
      manager = validationManager;
    } finally {
      await manager?.cancelAll();
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousChildMarker === undefined)
        delete process.env.PI_SHARP_AGENTS_SUBAGENT;
      else process.env.PI_SHARP_AGENTS_SUBAGENT = previousChildMarker;
      if (previousScript === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previousScript;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "real Pi child: explore keeps MCP tools out while generalist calls a direct MCP server tool",
  { skip: !RUN_REAL_PI, timeout: 120_000 },
  async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "sharp-agents-mcp-integration-"),
    );
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousChildMarker = process.env.PI_SHARP_AGENTS_SUBAGENT;
    const previousScript = process.argv[1];
    let manager: ExecutionManager | undefined;
    try {
      const agentDir = path.join(root, "agent");
      const cwd = path.join(root, "workspace");
      const parentSessionDir = path.join(root, "parent-sessions");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });

      const fixturePath = fileURLToPath(
        new URL("./fixtures/faux-provider.ts", import.meta.url),
      );
      const mcpServerScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const tools = [
  {
    name: "echo",
    description: "Echo input text",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
  },
  {
    name: "script_only",
    description: "Script-only MCP tool",
    inputSchema: { type: "object", properties: { text: { type: "string" } } }
  }
];
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined || request.id === null) return;
  if (request.method === "initialize") {
    reply(request.id, {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "sharptest", version: "1.0.0" }
    });
    return;
  }
  if (request.method === "ping") {
    reply(request.id, {});
    return;
  }
  if (request.method === "tools/list") {
    reply(request.id, { tools });
    return;
  }
  if (request.method === "tools/call") {
    const name = request.params && request.params.name;
    const args = (request.params && request.params.arguments) || {};
    if (name === "echo") {
      reply(request.id, { content: [{ type: "text", text: "echo:" + (args.text || "") }], isError: false });
    } else {
      reply(request.id, { content: [{ type: "text", text: "script-only" }], isError: false });
    }
    return;
  }
  reply(request.id, {});
});
rl.on("close", () => process.exit(0));
`;
      const mcpExtensionPath = path.join(root, "test-mcp-server.mjs");
      fs.writeFileSync(
        mcpExtensionPath,
        `export default function registerSharpTestMcp(pi) {
  pi.registerMcpServer("sharptest", {
    command: process.execPath,
    args: ["-e", ${JSON.stringify(mcpServerScript)}],
    exposure: "direct",
    toolExposure: { script_only: "codemode" }
  });
}
`,
      );

      const paths = getConfigPaths(cwd, agentDir);
      fs.mkdirSync(path.dirname(paths.userConfig), { recursive: true });
      fs.writeFileSync(
        paths.userConfig,
        `[subagent]\nextensions = [${[fixturePath, mcpExtensionPath].map((entry) => JSON.stringify(entry)).join(", ")}]\n`,
      );

      process.env.PI_CODING_AGENT_DIR = agentDir;
      delete process.env.PI_SHARP_AGENTS_SUBAGENT;
      const packageEntry = fileURLToPath(
        import.meta.resolve("@earendil-works/pi-coding-agent"),
      );
      process.argv[1] = path.join(
        path.dirname(packageEntry),
        "bundle",
        "cli.js",
      );

      const runtime = await ModelRuntime.create({
        authPath: path.join(agentDir, "auth.json"),
        modelsPath: null,
        refreshOnCreate: false,
      });
      const models = new ModelRegistry(runtime);
      models.registerProvider(faux.provider);
      await models.refresh({ allowNetwork: false });
      assert.ok(
        models
          .getAvailable()
          .some(
            (model) =>
              model.provider === "sharp-test" && model.id === "model-a",
          ),
      );

      const loaded = loadConfiguration(cwd, {
        agentDir,
        projectTrusted: false,
      });
      assert.equal(loaded.error, undefined);
      const config = loaded.snapshot;
      assert.ok(config);
      assert.deepEqual(config.subagentExtensions, [
        fixturePath,
        mcpExtensionPath,
      ]);
      const registry = discoverAgents(config, { projectTrusted: false });
      assert.ok(registry.agents.has("explore"));
      assert.ok(registry.agents.has("generalist"));

      const configuredModelPoolEntries: Record<string, ModelPoolEntry> = {
        "model-a-low": {
          model: "sharp-test/model-a",
          thinking: "low",
          level: "M1",
          label: "model-a-low",
          tags: [],
          modalities: ["text"],
        },
      };
      const sessions = new SessionStore(paths.storageRoot);
      const records = new RecordStore(sessions);
      const parent = SessionManager.create(cwd, parentSessionDir, {
        id: "parent-mcp-test",
      });
      parent.appendMessage({
        role: "user",
        content: "parent conversation",
        timestamp: Date.now(),
      });
      const fakePi = {
        appendEntry: (customType: string, data?: unknown) => {
          parent.appendCustomEntry(customType, data);
        },
      } as unknown as ExtensionAPI;
      const ctx = {
        cwd,
        sessionManager: parent,
        modelRegistry: models,
        scopedModels: [],
        hasUI: false,
        isProjectTrusted: () => false,
        ui: { confirm: async () => false },
      } as unknown as ExtensionToolContext;
      manager = new ExecutionManager(new PiProcessExecutor(), records, 2);
      const tool = createAgentTool({
        pi: fakePi,
        records,
        manager,
        getConfig: () => config,
        getConfigError: () => undefined,
        getRegistry: () => registry,
        getModelPoolEntries: () => configuredModelPoolEntries,
      });

      const result = await tool.execute(
        "mcp-policy-batch",
        {
          subagent_arr: [
            {
              mode: "create",
              label: "Explore MCP visibility",
              agent_type: "explore",
              prompt: "REPORT_CHILD_TOOLS",
              model: "sharp-test/model-a",
              thinking: "low",
            },
            {
              mode: "create",
              label: "Generalist MCP call",
              agent_type: "generalist",
              prompt: "INVOKE_TEST_MCP",
              model: "sharp-test/model-a",
              thinking: "low",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      const exploreRun = result.details.results[0];
      const generalistRun = result.details.results[1];
      assert.equal(result.details.results.length, 2);
      assert.equal(exploreRun?.status, "completed", textOf(result));
      assert.equal(generalistRun?.status, "completed", textOf(result));

      const rawExploreTools =
        exploreRun?.output.match(/CHILD_TOOLS=([^;]*)/)?.[1];
      assert.ok(
        rawExploreTools,
        `Missing CHILD_TOOLS in ${exploreRun?.output}`,
      );
      const exploreTools = rawExploreTools.split(",").filter(Boolean);
      assert.deepEqual([...exploreTools].sort(), [
        "find",
        "grep",
        "ls",
        "read",
        "run_service",
      ]);
      assert.equal(
        exploreTools.some((toolName) => toolName.startsWith("mcp__")),
        false,
      );
      assert.equal(exploreTools.includes("codemode"), false);
      assert.equal(exploreTools.includes("tool_search"), false);

      const rawGeneralistTools =
        generalistRun?.output.match(/CHILD_TOOLS=([^;]*)/)?.[1];
      assert.ok(
        rawGeneralistTools,
        `Missing CHILD_TOOLS in ${generalistRun?.output}`,
      );
      const generalistTools = rawGeneralistTools.split(",").filter(Boolean);
      assert.ok(
        generalistTools.includes("mcp__sharptest__echo"),
        generalistRun?.output,
      );
      assert.match(generalistRun?.output ?? "", /MCP_CALL_RESULT=/);
      assert.match(
        generalistRun?.output ?? "",
        /echo:hello-mcp/,
        generalistRun?.output,
      );
    } finally {
      await manager?.cancelAll();
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousChildMarker === undefined)
        delete process.env.PI_SHARP_AGENTS_SUBAGENT;
      else process.env.PI_SHARP_AGENTS_SUBAGENT = previousChildMarker;
      if (previousScript === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previousScript;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
