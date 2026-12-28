import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  formatAgentDiagnostics,
  type DiagnosticsState,
} from "../src/diagnostics.ts";
import type { ConfigSnapshot, ModelPoolEntry } from "../src/types.ts";

function model(provider: string, id: string, input = ["text"]): Model<Api> {
  return {
    provider,
    id,
    input,
    reasoning: true,
    contextWindow: 1000,
  } as Model<Api>;
}

function modelPoolEntry(
  modelId: string,
  thinking: ModelPoolEntry["thinking"],
): ModelPoolEntry {
  return {
    model: modelId,
    thinking,
    level: "M1",
    label: `${modelId.slice(modelId.indexOf("/") + 1)}-${thinking}`,
    modalities: ["text"],
    tags: [],
  };
}

function validConfig(): ConfigSnapshot {
  return {
    version: 1,
    execution: {
      maxTasksPerCall: 8,
      maxConcurrency: 1,
      taskTimeoutSec: 10,
      agentScope: "user",
      confirmProjectAgents: false,
    },
    subagentExtensions: [],
    modelPoolExclusions: { excludedModels: [], excludedPrefixes: [] },
    paths: {
      userConfig: "user-config",
      projectConfig: "project-config",
      userModelPool: "user-model-pool",
      userModelTags: "user-model-tags",
      projectModelPool: "project-model-pool",
      userAgentsDir: "user-agents",
      projectAgentsDir: "project-agents",
      storageRoot: "storage",
    },
  };
}

test("diagnostics identify base runtime models, missing configuration and orphan combinations", () => {
  const configured = model("p", "configured");
  const missing = model("p", "org/missing");
  const unsupported = model("p", "text-only");
  const outOfScope = model("p", "scoped-out");
  const registeredUnavailable = model("p", "registered-unavailable");
  const all = [configured, missing, unsupported, outOfScope];
  const ctx = {
    modelRegistry: {
      getAvailable: () => all,
      getAll: () => [...all, registeredUnavailable],
    },
    scopedModels: [
      { model: configured },
      { model: missing },
      { model: unsupported },
    ],
    isProjectTrusted: () => false,
  } as unknown as ExtensionCommandContext;
  const config = validConfig();
  config.subagentExtensions = ["npm:user-approved", "/extensions/local.ts"];
  const state: DiagnosticsState = {
    config,
    registry: { agents: new Map(), diagnostics: [] },
    modelPoolEntries: {
      "configured-low": modelPoolEntry("p/configured", "low"),
      "missing-orphan-low": modelPoolEntry("p/not-installed", "low"),
      "text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
      "scoped-out-low": modelPoolEntry("p/scoped-out", "low"),
      "registered-unavailable-low": modelPoolEntry(
        "p/registered-unavailable",
        "low",
      ),
    },
    records: [],
    recordDiagnostics: [],
    activeCount: 0,
    queuedCount: 0,
  };
  const text = formatAgentDiagnostics(ctx, state);
  assert.match(
    text,
    /subagent extensions: npm:user-approved, \/extensions\/local\.ts/,
  );
  assert.match(text, /Available model \+ thinking combinations/);
  assert.match(
    text,
    /model=p\/configured \| thinking=low \| source=configured \| level=M1 \| label=configured-low/,
  );
  assert.match(
    text,
    /missing model pool configuration[\s\S]*- p\/org\/missing/,
  );
  assert.doesNotMatch(
    text,
    /missing model pool configuration[\s\S]*- p\/configured/,
  );
  assert.match(
    text,
    /not-installed-low \| model=p\/not-installed \| thinking=low \| reason=model unregistered/,
  );
  assert.match(
    text,
    /text-only-xhigh \| model=p\/text-only \| thinking=xhigh \| reason=thinking unsupported/,
  );
  assert.match(
    text,
    /scoped-out-low \| model=p\/scoped-out \| thinking=low \| reason=out of scope/,
  );
  assert.match(
    text,
    /registered-unavailable-low \| model=p\/registered-unavailable \| thinking=low \| reason=model unavailable/,
  );
  assert.doesNotMatch(text, /billing=|size=|strengths=|excluded=|note=/);
});

test("diagnostics identify the main Agent fallback without reporting it as missing configuration", () => {
  const main = model("p", "main", ["text", "image"]);
  const other = model("p", "other");
  const ctx = {
    model: main,
    thinkingLevel: "high",
    modelRegistry: {
      getAvailable: () => [main, other],
      getAll: () => [main, other],
    },
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionCommandContext;
  const state: DiagnosticsState = {
    config: validConfig(),
    registry: { agents: new Map(), diagnostics: [] },
    modelPoolEntries: {},
    records: [],
    recordDiagnostics: [],
    activeCount: 0,
    queuedCount: 0,
  };
  const text = formatAgentDiagnostics(ctx, state);
  assert.match(
    text,
    /subagent extensions: \(none; Pi built-ins are always loaded\)/,
  );
  assert.match(
    text,
    /model=p\/main \| thinking=high \| source=main-agent-fallback \| label=main-high/,
  );
  assert.match(text, /modalities=text,image/);
  assert.doesNotMatch(text, /source=main-agent-fallback[^\n]*level=/);
  const missing = text
    .split(
      "## Available models missing model pool configuration (new delegation blocked)",
    )[1]
    ?.split("##")[0];
  assert.ok(missing);
  assert.doesNotMatch(missing, /p\/main/);
  assert.match(missing, /p\/other/);
});

test("diagnostics show main fallback for an all-orphan pool and still list every orphan reason", () => {
  const main = model("p", "main");
  const textOnly = model("p", "text-only");
  const scopedOut = model("p", "scoped-out");
  const registeredUnavailable = model("p", "registered-unavailable");
  const available = [main, textOnly, scopedOut];
  const all = [...available, registeredUnavailable];
  const ctx = {
    model: main,
    thinkingLevel: "high",
    modelRegistry: { getAvailable: () => available, getAll: () => all },
    scopedModels: [{ model: main }, { model: textOnly }],
    isProjectTrusted: () => false,
  } as unknown as ExtensionCommandContext;
  const state: DiagnosticsState = {
    config: validConfig(),
    registry: { agents: new Map(), diagnostics: [] },
    modelPoolEntries: {
      "not-installed-low": modelPoolEntry("p/not-installed", "low"),
      "registered-unavailable-low": modelPoolEntry(
        "p/registered-unavailable",
        "low",
      ),
      "scoped-out-low": modelPoolEntry("p/scoped-out", "low"),
      "text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
    },
    records: [],
    recordDiagnostics: [],
    activeCount: 0,
    queuedCount: 0,
  };
  const text = formatAgentDiagnostics(ctx, state);
  const availableSection = text
    .split("## Available model + thinking combinations")[1]
    ?.split("## Available models missing")[0];
  assert.ok(availableSection);
  assert.match(
    availableSection,
    /model=p\/main \| thinking=high \| source=main-agent-fallback \| label=main-high/,
  );
  assert.doesNotMatch(availableSection, /level=|tags=/);
  assert.doesNotMatch(
    availableSection,
    /not-installed-low|scoped-out-low|text-only-xhigh/,
  );
  assert.match(
    text,
    /not-installed-low \| model=p\/not-installed \| thinking=low \| reason=model unregistered/,
  );
  assert.match(
    text,
    /registered-unavailable-low \| model=p\/registered-unavailable \| thinking=low \| reason=model unavailable/,
  );
  assert.match(
    text,
    /scoped-out-low \| model=p\/scoped-out \| thinking=low \| reason=out of scope/,
  );
  assert.match(
    text,
    /text-only-xhigh \| model=p\/text-only \| thinking=xhigh \| reason=thinking unsupported/,
  );
  const missingSection = text
    .split(
      "## Available models missing model pool configuration (new delegation blocked)",
    )[1]
    ?.split("##")[0];
  assert.ok(missingSection);
  assert.doesNotMatch(missingSection, /p\/main/);
});

test("diagnostics never advertise main fallback while configuration failed or is uninitialized", () => {
  const main = model("p", "main", ["text", "image"]);
  const ctx = {
    model: main,
    thinkingLevel: "high",
    modelRegistry: { getAvailable: () => [main], getAll: () => [main] },
    scopedModels: [],
    isProjectTrusted: () => false,
  } as unknown as ExtensionCommandContext;
  const baseState = {
    registry: { agents: new Map(), diagnostics: [] },
    modelPoolEntries: {},
    records: [],
    recordDiagnostics: [],
    activeCount: 0,
    queuedCount: 0,
  };

  const failed = formatAgentDiagnostics(ctx, {
    ...baseState,
    configError: "model_pool contains an invalid field",
  });
  assert.match(
    failed,
    /Configuration error: model_pool contains an invalid field/,
  );
  assert.match(
    failed,
    /Available model \+ thinking combinations[\s\S]*?none \(configuration error; no executable delegation candidates\)/,
  );
  assert.doesNotMatch(failed, /source=main-agent-fallback/);

  const uninitialized = formatAgentDiagnostics(ctx, baseState);
  assert.match(
    uninitialized,
    /none \(configuration is not initialized; no executable delegation candidates\)/,
  );
  assert.doesNotMatch(uninitialized, /source=main-agent-fallback/);
});
