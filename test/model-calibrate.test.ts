import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_ENV } from "../src/constants.ts";
import {
  createModelCalibrateExtension,
  encodeModelId,
  getCalibrationFileName,
  getCalibrationFilePath,
  MODEL_CALIBRATE_SECTION,
} from "../src/model-calibrate.ts";

type Handler = (event: any, ctx: any) => unknown;

function createHarness(calibrationDir: string, hasUI = true) {
  const handlers = new Map<string, Handler[]>();
  const notifications: string[] = [];
  const pi = {
    on(event: string, handler: Handler) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
      return () => {};
    },
  } as unknown as ExtensionAPI;

  createModelCalibrateExtension(calibrationDir)(pi);

  const ctx = {
    hasUI,
    ui: {
      notify(message: string, level?: string) {
        notifications.push(`${level}:${message}`);
      },
    },
  };

  return {
    notifications,
    async emit(
      event: string,
      payload: Record<string, unknown> = {},
      ctxOverride?: unknown,
    ) {
      for (const handler of handlers.get(event) ?? []) {
        await handler({ type: event, ...payload }, ctxOverride ?? ctx);
      }
    },
  };
}

function createPromptEvent(
  modelId?: string,
  sections: Record<string, string> = {},
) {
  return {
    systemPromptOptions: {
      model: modelId
        ? { id: modelId, name: modelId, provider: "test" }
        : undefined,
      sections,
    },
  };
}

function makeTempDir(t: { after: (fn: () => unknown) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-calibrate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withSubagentEnv(
  t: { after: (fn: () => void) => void },
  value: string | undefined,
): void {
  const previous = process.env[SUBAGENT_ENV];
  t.after(() => {
    if (previous === undefined) delete process.env[SUBAGENT_ENV];
    else process.env[SUBAGENT_ENV] = previous;
  });
  if (value === undefined) delete process.env[SUBAGENT_ENV];
  else process.env[SUBAGENT_ENV] = value;
}

test("encodeModelId and getCalibrationFileName match the shared contract vectors", () => {
  const vectors: Array<[string, string]> = [
    ["k3.1-pro", "k3.1-pro.toml"],
    ["Foo", "%46oo.toml"],
    ["foo", "foo.toml"],
    ["con", "%63on.toml"],
    ["vendor/Model:A", "vendor%2F%4Dodel%3A%41.toml"],
    ["../outside", "..%2Foutside.toml"],
    ['<>:"/\\|?*', "%3C%3E%3A%22%2F%5C%7C%3F%2A.toml"],
  ];
  for (const [modelId, expected] of vectors) {
    assert.equal(getCalibrationFileName(modelId), expected, modelId);
  }

  const dir = path.join(os.tmpdir(), "calibrate-dir-check");
  const traversalPath = getCalibrationFilePath(dir, "../outside");
  assert.equal(path.dirname(traversalPath), dir);
  assert.equal(path.basename(traversalPath), "..%2Foutside.toml");
  assert.notEqual(encodeModelId("a/b"), encodeModelId("a%2Fb"));
});

test("session_start creates the calibration directory recursively", async (t) => {
  const root = makeTempDir(t);
  const calibrationDir = path.join(root, "nested", "sharp-agents", "calibrate");
  const harness = createHarness(calibrationDir);
  await harness.emit("session_start");
  assert.equal(fs.statSync(calibrationDir).isDirectory(), true);
});

test("parses BOM and triple-single-quote literal strings and joins main parts", async (t) => {
  withSubagentEnv(t, undefined);
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "k3.1-pro");
  fs.writeFileSync(
    filePath,
    "\uFEFFcommon = '''\n  共用规则 line1\n  \\n literal\n'''\nmain = '''\n主 Agent 规则\n'''\nsubagent = '''子规则'''\n",
    "utf8",
  );
  const harness = createHarness(dir);
  const event = createPromptEvent("k3.1-pro");
  await harness.emit("before_agent_start", event);

  assert.equal(
    event.systemPromptOptions.sections[MODEL_CALIBRATE_SECTION],
    "共用规则 line1\n  \\n literal\n\n主 Agent 规则",
  );
  assert.equal(harness.notifications.length, 0);
});

test("main mode uses common+main and subagent mode uses common+subagent read live", async (t) => {
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "k3.1-pro");
  fs.writeFileSync(
    filePath,
    'common = "  COMMON  "\nmain = "  MAIN  "\nsubagent = "  SUB  "\n',
    "utf8",
  );
  const harness = createHarness(dir);
  const sections: Record<string, string> = {};

  withSubagentEnv(t, "0");
  const mainEvent = createPromptEvent("k3.1-pro", sections);
  await harness.emit("before_agent_start", mainEvent);
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "COMMON\n\nMAIN");

  process.env[SUBAGENT_ENV] = "1";
  await harness.emit("before_agent_start", mainEvent);
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "COMMON\n\nSUB");

  delete process.env[SUBAGENT_ENV];
  await harness.emit("before_agent_start", mainEvent);
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "COMMON\n\nMAIN");
});

test("empty main with non-empty common injects exactly trimmed common without subagent", async (t) => {
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "model-a");
  fs.writeFileSync(
    filePath,
    "common = '''\n  共用规则 \n  line2  \n'''\nmain = \"\"\nsubagent = \"SUB RULE\"\n",
    "utf8",
  );
  const harness = createHarness(dir);
  const sections: Record<string, string> = {};

  withSubagentEnv(t, undefined);
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "共用规则 \n  line2");

  process.env[SUBAGENT_ENV] = "0";
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "共用规则 \n  line2");
  assert.equal(harness.notifications.length, 0);
});

test("empty common with non-empty role key injects exactly that key without leading separator", async (t) => {
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "model-a");
  fs.writeFileSync(
    filePath,
    'common = ""\nmain = "MAIN ONLY"\nsubagent = "  SUB ONLY  "\n',
    "utf8",
  );
  const harness = createHarness(dir);
  const sections: Record<string, string> = {};

  withSubagentEnv(t, undefined);
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "MAIN ONLY");

  process.env[SUBAGENT_ENV] = "1";
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "SUB ONLY");
  assert.equal(harness.notifications.length, 0);
});

test("empty or whitespace effective keys delete existing section without notifications", async (t) => {
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "model-a");
  const harness = createHarness(dir);
  const sections = { [MODEL_CALIBRATE_SECTION]: "stale" };

  withSubagentEnv(t, undefined);
  fs.writeFileSync(
    filePath,
    'common = ""\nmain = "  "\nsubagent = "SUB"\n',
    "utf8",
  );
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);

  sections[MODEL_CALIBRATE_SECTION] = "stale again";
  fs.writeFileSync(
    filePath,
    'common = "\\t\\n"\nmain = ""\nsubagent = ""\n',
    "utf8",
  );
  process.env[SUBAGENT_ENV] = "1";
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
  assert.equal(harness.notifications.length, 0);
});

test("subagent deletes section when only main is present, and empty values clear section", async (t) => {
  withSubagentEnv(t, "1");
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "model-a");
  const harness = createHarness(dir);

  fs.writeFileSync(filePath, 'main = "MAIN ONLY"\n', "utf8");
  const sections = { [MODEL_CALIBRATE_SECTION]: "stale" };
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);

  fs.writeFileSync(
    filePath,
    'common = "  "\nsubagent = ""\nmain = "MAIN"\n',
    "utf8",
  );
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);

  fs.writeFileSync(filePath, "", "utf8");
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
  assert.equal(harness.notifications.length, 0);
});

test("ENOENT deletes section without error notification and resets error dedup", async (t) => {
  withSubagentEnv(t, undefined);
  const dir = makeTempDir(t);
  const harness = createHarness(dir);
  const filePath = getCalibrationFilePath(dir, "model-a");
  const sections = { [MODEL_CALIBRATE_SECTION]: "stale" };

  fs.writeFileSync(filePath, "broken = 1\n", "utf8");
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
  assert.equal(harness.notifications.length, 1);

  fs.rmSync(filePath);
  sections[MODEL_CALIBRATE_SECTION] = "stale again";
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
  assert.equal(harness.notifications.length, 1);

  // 之前的错误已被 ENOENT 解决，同一失败会再次报告。
  fs.writeFileSync(filePath, "broken = 1\n", "utf8");
  await harness.emit(
    "before_agent_start",
    createPromptEvent("model-a", sections),
  );
  assert.equal(harness.notifications.length, 2);
});

test("clears stale calibration when model ID is missing", async (t) => {
  const harness = createHarness(makeTempDir(t));
  const sections = { [MODEL_CALIBRATE_SECTION]: "旧模型规则" };
  await harness.emit(
    "before_agent_start",
    createPromptEvent(undefined, sections),
  );
  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
});

for (const [label, source] of [
  ["unknown key", 'extra = "nope"\ncommon = "x"\n'],
  ["number value", "common = 123\n"],
  ["Date value", "common = 2024-01-01\n"],
  ["boolean value", "main = true\n"],
  ["array value", 'subagent = ["x"]\n'],
  ["unclosed literal string", "common = '''\nnever closed\n"],
] as const) {
  test(`rejects ${label} without throwing, notifies once, and recovers after fix`, async (t) => {
    withSubagentEnv(t, undefined);
    const dir = makeTempDir(t);
    const filePath = getCalibrationFilePath(dir, "model-a");
    fs.writeFileSync(filePath, source, "utf8");
    const harness = createHarness(dir);
    const sections = { [MODEL_CALIBRATE_SECTION]: "旧模型规则" };
    const event = createPromptEvent("model-a", sections);

    await harness.emit("before_agent_start", event);
    await harness.emit("before_agent_start", event);
    assert.equal(MODEL_CALIBRATE_SECTION in sections, false, label);
    assert.equal(harness.notifications.length, 1, label);
    assert.match(harness.notifications[0]!, /^error:model-calibrate: /);

    fs.writeFileSync(filePath, 'common = "恢复校准"\n', "utf8");
    await harness.emit("before_agent_start", event);
    assert.equal(sections[MODEL_CALIBRATE_SECTION], "恢复校准");
    assert.equal(harness.notifications.length, 1);

    // 修复后的一次运行会重置去重，同一失败会再次通知。
    fs.writeFileSync(filePath, source, "utf8");
    await harness.emit("before_agent_start", event);
    assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
    assert.equal(harness.notifications.length, 2);
  });
}

test("non-ENOENT read errors delete section, deduplicate, and support non-UI stderr", async (t) => {
  withSubagentEnv(t, undefined);
  const dir = makeTempDir(t);
  // 用与预期 .toml 同名的目录，使 readFile 在所有平台上都失败。
  fs.mkdirSync(getCalibrationFilePath(dir, "broken"));
  const harness = createHarness(dir, false);
  const sections = { [MODEL_CALIBRATE_SECTION]: "旧模型规则" };
  const event = createPromptEvent("broken", sections);

  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = originalError;
  });

  await harness.emit("before_agent_start", event);
  await harness.emit("before_agent_start", event);

  assert.equal(MODEL_CALIBRATE_SECTION in sections, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /^\[model-calibrate\] Failed to load /);
});

test("reloads edited files on every run and resets lastReportedError after success", async (t) => {
  withSubagentEnv(t, undefined);
  const dir = makeTempDir(t);
  const filePath = getCalibrationFilePath(dir, "model-a");
  fs.writeFileSync(filePath, 'common = "V1"\n', "utf8");
  const harness = createHarness(dir);
  const sections: Record<string, string> = {};
  const event = createPromptEvent("model-a", sections);

  await harness.emit("before_agent_start", event);
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "V1");

  fs.writeFileSync(filePath, 'common = "V2"\n', "utf8");
  await harness.emit("before_agent_start", event);
  assert.equal(sections[MODEL_CALIBRATE_SECTION], "V2");
});
