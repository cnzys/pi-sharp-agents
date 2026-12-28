import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  buildModelCatalog,
  formatCatalogLine,
  getSupportedThinkingLevels,
  resolveModel,
  resolveRuntimeModel,
  type ModelCatalogContext,
} from "../src/catalog.ts";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import {
  buildAgentDirectorySection,
  buildModelDirectorySection,
  buildRuntimeModelDirectorySection,
  buildStaticRoutingSection,
} from "../src/routing-context.ts";
import type {
  AgentDefinition,
  AgentRegistry,
  ConfigSnapshot,
  ModelPoolEntry,
} from "../src/types.ts";

function makeModel(
  provider: string,
  id: string,
  options: {
    reasoning?: boolean;
    input?: string[];
    thinkingLevelMap?: Record<string, string | null>;
  } = {},
): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://example.invalid",
    input: options.input ?? ["text"],
    reasoning: options.reasoning ?? true,
    contextWindow: 128000,
    maxTokens: 8192,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(options.thinkingLevelMap
      ? { thinkingLevelMap: options.thinkingLevelMap }
      : {}),
  } as unknown as Model<Api>;
}

function makeContext(
  available: Model<Api>[],
  scopedModels: Array<{
    model: Model<Api>;
    thinkingLevel?: "low" | "high";
  }> = [],
  main?: { model: Model<Api>; thinkingLevel: ModelPoolEntry["thinking"] },
): ModelCatalogContext {
  return {
    modelRegistry: { getAvailable: () => available },
    scopedModels,
    ...(main ? { model: main.model, thinkingLevel: main.thinkingLevel } : {}),
  } as unknown as ModelCatalogContext;
}

function modelPoolEntry(
  model = "p/text-only",
  thinking: ModelPoolEntry["thinking"] = "low",
  overrides: Partial<ModelPoolEntry> = {},
): ModelPoolEntry {
  return {
    model,
    thinking,
    level: "M1",
    label: `${model.slice(model.indexOf("/") + 1)}-${thinking}`,
    modalities: ["text"],
    tags: [],
    ...overrides,
  };
}

function makeAgent(name: string): AgentDefinition {
  return {
    name,
    description: `${name} description`,
    systemPrompt: `${name} prompt`,
    source: "built-in",
    filePath: `${name}.md`,
    ignoredDirectives: [],
  };
}

function configAt(cwd: string, scopedAgents?: string[]): ConfigSnapshot {
  return {
    version: 1,
    execution: {
      maxTasksPerCall: 8,
      maxConcurrency: 4,
      taskTimeoutSec: 900,
      agentScope: "user",
      confirmProjectAgents: true,
    },
    subagentExtensions: [],
    modelPoolExclusions: { excludedModels: [], excludedPrefixes: [] },
    ...(scopedAgents !== undefined ? { scopedAgents } : {}),
    paths: getConfigPaths(cwd, path.join(cwd, "agent")),
  };
}

function writeProjectModelPoolEntry(
  config: ConfigSnapshot,
  ctx: ModelCatalogContext,
): void {
  const selected = ctx.modelRegistry
    .getAvailable()
    .find((candidate) =>
      ctx.scopedModels.some(
        (scoped) =>
          `${scoped.model.provider}/${scoped.model.id}` ===
          `${candidate.provider}/${candidate.id}`,
      ),
    );
  assert.ok(selected);
  const label = `${selected.id}-low`;
  fs.mkdirSync(path.dirname(config.paths.projectModelPool), {
    recursive: true,
  });
  fs.writeFileSync(
    config.paths.projectModelPool,
    `[models."${label}"]
model = "${selected.provider}/${selected.id}"
thinking = "low"
level = "M0"
label = "${label}"
modalities = ["text","image"]
`,
  );
}

test("catalog is one entry per exact configured model + thinking combination", () => {
  const model = makeModel("p", "org/text-only");
  const modelPoolEntries = {
    "text-only-low": modelPoolEntry("p/org/text-only", "low"),
    "text-only-high": modelPoolEntry("p/org/text-only", "high", {
      level: "M2",
    }),
    "orphan-model-low": modelPoolEntry("p/orphan-model"),
  };
  const catalog = buildModelCatalog(makeContext([model]), modelPoolEntries);
  assert.equal(catalog.length, 2);
  assert.ok(catalog.every((entry) => entry.source === "configured"));
  assert.deepEqual(
    catalog.map((entry) => entry.info.thinking),
    ["low", "high"],
  );
  const resolved = resolveModel(
    makeContext([model]),
    "p/org/text-only",
    "high",
    modelPoolEntries,
  );
  assert.ok(resolved.entry?.source === "configured");
  assert.deepEqual(resolved.entry.info.level, "M2");
  assert.match(
    resolveModel(
      makeContext([model]),
      "p/org/text-only",
      "medium",
      modelPoolEntries,
    ).error ?? "",
    /该 model \+ thinking 精确组合/,
  );
});

test("scope restricts base models only and runtime thinking remains authoritative", () => {
  const first = makeModel("p", "first");
  const second = makeModel("p", "second");
  const unavailableButScoped = makeModel("p", "unavailable");
  const ctx = makeContext(
    [first, second],
    [{ model: second, thinkingLevel: "high" }, { model: unavailableButScoped }],
  );
  const modelPoolEntries = {
    "first-low": modelPoolEntry("p/first"),
    "second-low": modelPoolEntry("p/second"),
  };
  assert.deepEqual(
    buildModelCatalog(ctx, modelPoolEntries).map((entry) => entry.key),
    ["p/second"],
  );
  assert.ok(
    buildModelCatalog(ctx, modelPoolEntries)[0]?.thinkingLevels.includes("low"),
  );
  assert.equal(resolveRuntimeModel(ctx, "p/second").entry?.id, "second");
  assert.match(
    resolveModel(ctx, "p/first", "low", modelPoolEntries).error ?? "",
    /不是可用的已配置组合/,
  );
});

test("supported thinking levels follow Pi reasoning and thinkingLevelMap semantics", () => {
  assert.deepEqual(
    getSupportedThinkingLevels(makeModel("p", "plain", { reasoning: false })),
    ["off"],
  );
  assert.deepEqual(getSupportedThinkingLevels(makeModel("p", "default")), [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
  ]);
  assert.deepEqual(
    getSupportedThinkingLevels(
      makeModel("p", "mapped", {
        thinkingLevelMap: { low: "light", xhigh: null, max: "maximum" },
      }),
    ),
    ["off", "minimal", "low", "medium", "high", "max"],
  );
});

test("runtime-loaded tags appear in exact catalog entries", (t) => {
  const cwd = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-capabilities-catalog-"),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  fs.mkdirSync(path.dirname(paths.userModelPool), { recursive: true });
  fs.writeFileSync(
    paths.userModelPool,
    `[models."text-only-low"]
model = "p/text-only"
thinking = "low"
level = "M1"
label = "text-only-low"
`,
  );
  fs.writeFileSync(
    paths.userModelTags,
    '[models."p/text-only"]\ntags = ["图片识别"]\n',
  );
  const loaded = loadConfiguration(cwd, { agentDir });
  assert.equal(loaded.error, undefined);
  const entry = buildModelCatalog(
    makeContext([makeModel("p", "text-only")]),
    loaded.modelPoolEntries,
  )[0];
  assert.ok(entry);
  assert.match(formatCatalogLine(entry), /tags=图片识别/);
});

test("catalog lines show exact configured field order and modality intersection only", () => {
  const model = makeModel("p", "text-only", {
    input: ["text"],
    thinkingLevelMap: { xhigh: null },
  });
  const entry = buildModelCatalog(makeContext([model]), {
    "text-only-low": modelPoolEntry("p/text-only", "low", {
      level: "M2",
      modalities: ["text", "image", "audio"],
      tags: ["图片识别", "代码审查"],
    }),
    "text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
  })[0];
  assert.ok(entry);
  const line = formatCatalogLine(entry);
  assert.equal(
    line,
    "model=p/text-only | thinking=low | source=configured | level=M2 | label=text-only-low | context=128000 | modalities=text | tags=图片识别,代码审查",
  );
  assert.deepEqual(
    line.split(" | ").map((field) => field.slice(0, field.indexOf("="))),
    [
      "model",
      "thinking",
      "source",
      "level",
      "label",
      "context",
      "modalities",
      "tags",
    ],
  );
  assert.doesNotMatch(
    line,
    /billing|size=|strengths=|excluded=|note=|thinking_levels|thinking_supported/,
  );

  const emptyTags = formatCatalogLine(
    buildModelCatalog(makeContext([makeModel("p", "text-only")]), {
      "text-only-low": modelPoolEntry("p/text-only", "low"),
    })[0]!,
  );
  assert.ok(emptyTags.endsWith(" | tags="));
  assert.equal(
    buildModelCatalog(makeContext([model]), {
      "text-only-xhigh": modelPoolEntry("p/text-only", "xhigh"),
    }).length,
    0,
  );
});

test("catalog lines render scalar model combination level", () => {
  const model = makeModel("p", "combo-level");
  const entry = buildModelCatalog(makeContext([model]), {
    "combo-level-high": modelPoolEntry("p/combo-level", "high", {
      level: "M2",
    }),
  })[0];
  assert.ok(entry);
  assert.match(
    formatCatalogLine(entry),
    /source=configured \| level=M2 \| label=combo-level-high/,
  );
});

test("missing user file gives compact initialization guidance in the model section", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-bootstrap-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = loadConfiguration(cwd, {
    agentDir: path.join(cwd, "agent"),
  }).snapshot;
  assert.ok(config);
  const ignored = makeModel("p", "ignored");
  const selected = makeModel("p", "org/selected", { input: ["text", "image"] });
  const ctx = makeContext([ignored, selected], [{ model: selected }]);
  const section = buildModelDirectorySection(config, ctx, {}, undefined);
  assert.match(section, /\/skill:sharp-write-model-pool/);
  assert.ok(section.includes(config.paths.userModelPool));
  assert.match(section, /\/reload/);
  assert.match(section, /等待所有任务结束/);
  assert.match(section, /sharp_agents_runtime_models/);
  assert.doesNotMatch(
    section,
    /p\/ignored|p\/org\/selected|## Pi 运行时基础模型目录/,
  );
  writeProjectModelPoolEntry(config, ctx);
  const projectOnly = loadConfiguration(cwd, {
    agentDir: path.join(cwd, "agent"),
    projectTrusted: true,
  });
  assert.equal(projectOnly.error, undefined);
  assert.equal(fs.existsSync(config.paths.userModelPool), false);
  const projectSection = buildModelDirectorySection(
    config,
    ctx,
    projectOnly.modelPoolEntries,
    undefined,
  );
  assert.match(projectSection, /model=p\/org\/selected/);
  assert.doesNotMatch(projectSection, /初始化模型池配置/);
  assert.match(
    buildModelDirectorySection(config, ctx, {}, undefined),
    /当前没有可委派候选/,
  );
  fs.mkdirSync(path.dirname(config.paths.userModelPool), { recursive: true });
  fs.writeFileSync(config.paths.userModelPool, "", "utf8");
  assert.doesNotMatch(
    buildModelDirectorySection(config, ctx, {}, undefined),
    /初始化模型池配置/,
  );
});

test("routing sections separate static text, enabled agents and live model candidates", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = configAt(cwd, ["coder"]);
  const registry: AgentRegistry = {
    agents: new Map([
      ["explore", makeAgent("explore")],
      ["coder", makeAgent("coder")],
    ]),
    diagnostics: [],
  };
  const model = makeModel("kimi-coding", "k3.1-pro", {
    input: ["text", "image"],
  });
  const modelPoolEntries = {
    "k3-high": modelPoolEntry("kimi-coding/k3.1-pro", "high", {
      level: "M2",
      modalities: ["text", "image"],
      tags: ["图片识别"],
    }),
  };
  const ctx = makeContext([model]);
  const staticSection = buildStaticRoutingSection();
  const agentSection = buildAgentDirectorySection(config, registry);
  const modelSection = buildModelDirectorySection(
    config,
    ctx,
    modelPoolEntries,
    undefined,
  );
  assert.equal(
    staticSection,
    fs
      .readFileSync(new URL("../resources/routing.md", import.meta.url), "utf8")
      .trimEnd(),
  );
  assert.ok(staticSection.length > 0);
  assert.doesNotMatch(
    staticSection,
    /## 当前启用的 Agent|## 当前可用模型（委派候选）|## Pi 运行时基础模型目录/,
  );
  assert.match(agentSection, /^## 当前启用的 Agent/m);
  assert.match(agentSection, /- coder \(built-in\)/);
  assert.doesNotMatch(agentSection, /- explore \(built-in\)/);
  assert.match(
    modelSection,
    /model=kimi-coding\/k3.1-pro \| thinking=high \| source=configured \| level=M2/,
  );
  assert.match(modelSection, /tags=图片识别/);
  assert.doesNotMatch(
    modelSection,
    /max_supported_task_difficulty=|billing=|size=|strengths=|excluded=|note=/,
  );
  assert.match(
    buildAgentDirectorySection({ ...config, scopedAgents: [] }, registry),
    /当前没有启用的 agent_type/,
  );
});

test("live model and runtime directories preserve scope separation", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-routing-live-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const model = makeModel("p", "live");
  const outsideScope = makeModel("p", "outside-scope", {
    input: ["text", "image"],
  });
  const registry: AgentRegistry = {
    agents: new Map([["coder", makeAgent("coder")]]),
    diagnostics: [],
  };
  const modelPoolEntries = { "live-low": modelPoolEntry("p/live") };
  const ctx = makeContext([model, outsideScope], [{ model }]);
  const section = buildModelDirectorySection(
    configAt(cwd),
    ctx,
    modelPoolEntries,
    undefined,
  );
  assert.match(section, /model=p\/live \| thinking=low \| source=configured/);
  assert.doesNotMatch(section, /thinking_supported=/);
  assert.match(section, /level=M1/);
  assert.doesNotMatch(section, /outside-scope|max_supported_task_difficulty=/);
  const runtimeDirectory = buildRuntimeModelDirectorySection(ctx);
  assert.match(runtimeDirectory, /model=p\/outside-scope \| input=text,image/);
  assert.match(
    runtimeDirectory,
    /thinking_supported=off,minimal,low,medium,high/,
  );
  assert.match(runtimeDirectory, /不是委派候选/);
  assert.match(
    buildAgentDirectorySection(configAt(cwd), registry),
    /- coder \(built-in\)/,
  );
});

test("empty model_pool exposes only the main Agent's exact supported combination", () => {
  const main = makeModel("p", "org/main", { input: ["text", "image"] });
  const other = makeModel("p", "other");
  const ctx = makeContext([main, other], [], {
    model: main,
    thinkingLevel: "high",
  });
  const catalog = buildModelCatalog(ctx, {});
  assert.equal(catalog.length, 1);
  const entry = catalog[0];
  assert.ok(entry);
  assert.equal(entry.source, "main-agent-fallback");
  assert.equal(entry.key, "p/org/main");
  assert.equal(entry.info.thinking, "high");
  assert.equal(entry.info.label, "org/main-high");
  assert.deepEqual(entry.info.modalities, ["text", "image"]);
  assert.equal("difficulty" in entry.info, false);
  assert.equal("level" in entry.info, false);
  assert.equal("tags" in entry.info, false);
  assert.equal(
    resolveModel(ctx, "p/org/main", "high", {}).entry?.source,
    "main-agent-fallback",
  );
  assert.match(
    resolveModel(ctx, "p/org/main", "medium", {}).error ?? "",
    /合格的主 Agent 回退/,
  );
  assert.match(
    resolveModel(ctx, "p/other", "high", {}).error ?? "",
    /p\/other \+ high/,
  );

  const line = formatCatalogLine(entry);
  assert.match(line, /source=main-agent-fallback/);
  assert.match(line, /label=org\/main-high/);
  assert.match(line, /modalities=text,image/);
  assert.doesNotMatch(line, /level=|tags=|max_supported_task_difficulty=/);
});

test("main Agent fallback requires complete, available, scoped and thinking-compatible runtime state", () => {
  const main = makeModel("p", "main");
  const other = makeModel("p", "other");
  const eligible = { model: main, thinkingLevel: "high" as const };
  assert.equal(
    buildModelCatalog(makeContext([main], [], eligible), {}).length,
    1,
  );
  assert.equal(buildModelCatalog(makeContext([main]), {}).length, 0);
  const noThinking = makeContext([main], [], eligible);
  delete noThinking.thinkingLevel;
  assert.equal(buildModelCatalog(noThinking, {}).length, 0);
  assert.equal(
    buildModelCatalog(makeContext([main], [{ model: other }], eligible), {})
      .length,
    0,
  );
  assert.equal(
    buildModelCatalog(makeContext([other], [], eligible), {}).length,
    0,
  );
  const plain = makeModel("p", "main", { reasoning: false });
  assert.equal(
    buildModelCatalog(
      makeContext([plain], [], { model: plain, thinkingLevel: "high" }),
      {},
    ).length,
    0,
  );
  assert.equal(
    resolveModel(
      makeContext([plain], [], { model: plain, thinkingLevel: "high" }),
      "p/main",
      "high",
      {},
    ).entry,
    undefined,
  );
});

test("an executable configured candidate disables main fallback even when the main combination is unconfigured", () => {
  const main = makeModel("p", "main");
  const other = makeModel("p", "other");
  const ctx = makeContext([main, other], [], {
    model: main,
    thinkingLevel: "high",
  });
  const modelPoolEntries = {
    "other-low": modelPoolEntry("p/other", "low"),
    "orphan-low": modelPoolEntry("p/orphan", "low"),
  };
  const catalog = buildModelCatalog(ctx, modelPoolEntries);
  assert.deepEqual(
    catalog.map((entry) => [entry.key, entry.source]),
    [["p/other", "configured"]],
  );
  assert.equal(
    resolveModel(ctx, "p/main", "high", modelPoolEntries).entry,
    undefined,
  );
  assert.equal(
    resolveModel(ctx, "p/other", "low", modelPoolEntries).entry?.source,
    "configured",
  );
});

test("nonempty all-orphan model pools fall back only to the exact main combination for each orphan reason", async (t) => {
  const main = makeModel("p", "main");
  const unavailable = makeModel("p", "unavailable");
  const scopedOut = makeModel("p", "scoped-out");
  const plain = makeModel("p", "plain", { reasoning: false });
  const scenarios: Array<{
    name: string;
    ctx: ModelCatalogContext;
    pool: Record<string, ModelPoolEntry>;
    orphanModel: string;
    orphanThinking: ModelPoolEntry["thinking"];
  }> = [
    {
      name: "model unregistered",
      ctx: makeContext([main], [], { model: main, thinkingLevel: "high" }),
      pool: { "unregistered-low": modelPoolEntry("p/unregistered", "low") },
      orphanModel: "p/unregistered",
      orphanThinking: "low",
    },
    {
      name: "model unavailable",
      ctx: {
        modelRegistry: {
          getAvailable: () => [main],
          getAll: () => [main, unavailable],
        },
        scopedModels: [],
        model: main,
        thinkingLevel: "high",
      } as unknown as ModelCatalogContext,
      pool: { "unavailable-low": modelPoolEntry("p/unavailable", "low") },
      orphanModel: "p/unavailable",
      orphanThinking: "low",
    },
    {
      name: "out of scope",
      ctx: makeContext([main, scopedOut], [{ model: main }], {
        model: main,
        thinkingLevel: "high",
      }),
      pool: { "scoped-out-low": modelPoolEntry("p/scoped-out", "low") },
      orphanModel: "p/scoped-out",
      orphanThinking: "low",
    },
    {
      name: "thinking unsupported",
      ctx: makeContext([main, plain], [], {
        model: main,
        thinkingLevel: "high",
      }),
      pool: { "plain-low": modelPoolEntry("p/plain", "low") },
      orphanModel: "p/plain",
      orphanThinking: "low",
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, () => {
      const catalog = buildModelCatalog(scenario.ctx, scenario.pool);
      assert.equal(catalog.length, 1);
      const entry = catalog[0];
      assert.ok(entry);
      assert.equal(entry.source, "main-agent-fallback");
      assert.equal(entry.key, "p/main");
      assert.equal(entry.info.thinking, "high");
      assert.equal(formatCatalogLine(entry).includes("level="), false);
      assert.equal(
        resolveModel(scenario.ctx, "p/main", "high", scenario.pool).entry
          ?.source,
        "main-agent-fallback",
      );
      assert.equal(
        resolveModel(scenario.ctx, "p/main", "low", scenario.pool).entry,
        undefined,
      );
      assert.equal(
        resolveModel(scenario.ctx, "p/other", "high", scenario.pool).entry,
        undefined,
      );
      assert.equal(
        resolveModel(
          scenario.ctx,
          scenario.orphanModel,
          scenario.orphanThinking,
          scenario.pool,
        ).entry,
        undefined,
      );
    });
  }
});

test("all-orphan pools do not fall back when the main combination fails scope, availability or thinking support", () => {
  const main = makeModel("p", "main");
  const other = makeModel("p", "other");
  const plainMain = makeModel("p", "plain-main", { reasoning: false });
  const orphanPool = { "orphan-low": modelPoolEntry("p/orphan", "low") };

  const unavailableCtx = makeContext([], [], {
    model: main,
    thinkingLevel: "high",
  });
  assert.deepEqual(buildModelCatalog(unavailableCtx, orphanPool), []);
  assert.equal(
    resolveModel(unavailableCtx, "p/main", "high", orphanPool).entry,
    undefined,
  );

  const outOfScopeCtx = makeContext([main, other], [{ model: other }], {
    model: main,
    thinkingLevel: "high",
  });
  const outOfScopePool = { "other-xhigh": modelPoolEntry("p/other", "xhigh") };
  assert.deepEqual(buildModelCatalog(outOfScopeCtx, outOfScopePool), []);
  assert.equal(
    resolveModel(outOfScopeCtx, "p/main", "high", outOfScopePool).entry,
    undefined,
  );

  const unsupportedCtx = makeContext([plainMain], [], {
    model: plainMain,
    thinkingLevel: "high",
  });
  const unsupportedPool = {
    "plain-main-low": modelPoolEntry("p/plain-main", "low"),
  };
  assert.deepEqual(buildModelCatalog(unsupportedCtx, unsupportedPool), []);
  assert.equal(
    resolveModel(unsupportedCtx, "p/plain-main", "high", unsupportedPool).entry,
    undefined,
  );
});

test("live model directory marks the empty-configuration fallback without inventing routing metadata", (t) => {
  const cwd = fs.mkdtempSync(
    path.join(os.tmpdir(), "pi-sharp-fallback-routing-"),
  );
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const main = makeModel("p", "main", { input: ["text", "image"] });
  const config = configAt(cwd);
  const section = buildModelDirectorySection(
    config,
    makeContext([main], [], { model: main, thinkingLevel: "low" }),
    {},
    undefined,
  );
  assert.match(section, /source=main-agent-fallback/);
  assert.match(section, /label=main-low/);
  assert.doesNotMatch(section, /level=|max_supported_task_difficulty=|tags=/);
  const orphanSection = buildModelDirectorySection(
    config,
    makeContext([main, makeModel("p", "other")], [], {
      model: main,
      thinkingLevel: "low",
    }),
    { "orphan-xhigh": modelPoolEntry("p/missing", "xhigh") },
    undefined,
  );
  assert.match(orphanSection, /source=main-agent-fallback/);
  assert.doesNotMatch(orphanSection, /level=/);
});

test("configuration error suppresses candidates while runtime directory remains complete", () => {
  const main = makeModel("p", "main", { input: ["text", "image"] });
  const outsideScope = makeModel("p", "outside-scope");
  const ctx = makeContext([main, outsideScope], [{ model: main }], {
    model: main,
    thinkingLevel: "high",
  });
  const section = buildModelDirectorySection(
    configAt(os.tmpdir()),
    ctx,
    {},
    "model_pool contains an invalid field",
  );
  assert.match(
    section,
    /配置加载失败，Agent 工具不可用：model_pool contains an invalid field/,
  );
  assert.match(section, /包括主 Agent 回退在内的所有委派候选都不可用/);
  assert.doesNotMatch(section, /source=main-agent-fallback|source=configured/);
  const runtimeDirectory = buildRuntimeModelDirectorySection(ctx);
  assert.match(
    runtimeDirectory,
    /## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）/,
  );
  assert.match(runtimeDirectory, /model=p\/main \| input=text,image/);
  assert.match(runtimeDirectory, /thinking_supported=/);
  assert.match(runtimeDirectory, /model=p\/outside-scope \| input=text/);
  assert.match(runtimeDirectory, /不是委派候选/);
});
