import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import type { RunServiceTaskSummary } from "../src/run-service-manager.ts";
import type { RunServiceRuntimeResult } from "../src/run-service-runtime.ts";
import { ServicesOverlayComponent } from "../src/run-service-ui.ts";
import {
  RUN_SERVICE_DEFAULT_TAIL_BYTES,
  RUN_SERVICE_DEFAULT_TAIL_LINES,
  type RunServiceToolInput,
} from "../src/run-service-tool.ts";

class FakeRuntime {
  readonly calls: RunServiceToolInput[] = [];
  services: RunServiceTaskSummary[];

  constructor(services: RunServiceTaskSummary[]) {
    this.services = services;
  }

  async execute(args: RunServiceToolInput): Promise<RunServiceRuntimeResult> {
    this.calls.push(args);
    if (args.action === "list")
      return { action: "list", services: this.services };
    if (args.action === "logs") {
      return {
        action: "logs",
        service: args.service,
        taskId: "task-web",
        output:
          Array.from(
            { length: 40 },
            (_, index) => `log line ${index + 1}`,
          ).join("\n") + `\n\x1b[31mred\x1b[0m ${"界".repeat(80)}`,
        stdout: "",
        stderr: "",
        stdoutPath: "/tmp/stdout.log",
        stderrPath: "/tmp/stderr.log",
        truncated: false,
      };
    }
    if (args.action === "stop") {
      this.services = this.services.map((service) =>
        service.service === args.service
          ? { ...service, status: "stopping" as const }
          : service,
      );
      return {
        action: "stop",
        service: args.service,
        status: "stopping",
        message: "Service stop requested",
      };
    }
    throw new Error(`Unexpected action: ${args.action}`);
  }
}

function service(
  overrides: Partial<RunServiceTaskSummary> = {},
): RunServiceTaskSummary {
  return {
    service: "web",
    status: "running",
    taskId: "task-web",
    launchSpecHash: "hash-web",
    startedAt: "2025-01-01T00:00:00.000Z",
    pid: 1234,
    port: 3000,
    stdoutPath: "/tmp/run-services/web/stdout.log",
    stderrPath: "/tmp/run-services/web/stderr.log",
    ...overrides,
  };
}

function createComponent(t: TestContext, runtime: FakeRuntime) {
  let renders = 0;
  let closes = 0;
  const tui = {
    requestRender: () => {
      renders++;
    },
    terminal: { rows: 30 },
  } as unknown as TUI;
  const theme = {
    fg: (_token: string, text: string) => text,
    style: (text: string) => text,
  } as unknown as Theme;
  const component = new ServicesOverlayComponent({
    tui,
    theme,
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
    runtime,
    now: () => Date.parse("2025-01-01T00:01:05.000Z"),
    onClose: () => {
      closes++;
    },
  });
  t.after(() => component.dispose());
  return {
    component,
    get renders() {
      return renders;
    },
    get closes() {
      return closes;
    },
  };
}

function assertWidths(lines: readonly string[], width: number): void {
  for (const line of lines)
    assert.ok(
      visibleWidth(line) <= width,
      `line width ${visibleWidth(line)} exceeds ${width}: ${line}`,
    );
}

test("services overlay renders responsive columns without IO and handles list/log keyboard actions", async (t) => {
  const runtime = new FakeRuntime([
    service(),
    service({
      service: "worker",
      status: "stopped",
      taskId: "task-worker",
      pid: 5678,
      port: 4000,
      startedAt: "2025-01-01T00:00:10.000Z",
      finishedAt: "2025-01-01T00:00:20.000Z",
      stdoutPath: "/tmp/run-services/worker/stdout.log",
      stderrPath: "/tmp/run-services/worker/stderr.log",
    }),
  ]);
  const harness = createComponent(t, runtime);
  await harness.component.refresh();

  const wide = harness.component.render(130).join("\n");
  assert.match(wide, /web/);
  assert.match(wide, /running/);
  assert.match(wide, /1234/);
  assert.match(wide, /3000/);
  assert.match(wide, /1m5s/);
  assert.match(wide, /task-web/);
  assert.match(wide, /stdout: \/tmp\/run-services\/web\/stdout\.log/);
  assert.match(wide, /stderr: \/tmp\/run-services\/web\/stderr\.log/);
  assert.match(wide, /> web/);

  const narrow = harness.component.render(34).join("\n");
  assert.match(narrow, /web/);
  assert.match(narrow, /running/);
  assert.doesNotMatch(narrow, /pid/);
  assert.doesNotMatch(narrow, /uptime:/);
  assert.doesNotMatch(narrow, /taskId:/);
  assert.doesNotMatch(narrow, /stdout:/);
  for (const width of [20, 34, 80, 130])
    assertWidths(harness.component.render(width), width);

  const callsBeforeRender = runtime.calls.length;
  harness.component.render(130);
  harness.component.render(34);
  assert.equal(
    runtime.calls.length,
    callsBeforeRender,
    "render performed runtime IO",
  );

  harness.component.handleInput("\x1b[B");
  assert.match(harness.component.render(130).join("\n"), /> worker/);
  harness.component.handleInput("\x1b[A");
  assert.match(harness.component.render(130).join("\n"), /> web/);

  const callsBeforeRefresh = runtime.calls.length;
  harness.component.handleInput("r");
  await harness.component.refresh();
  assert.ok(runtime.calls.length > callsBeforeRefresh);

  harness.component.handleInput("l");
  await harness.component.refresh();
  const logsCall = runtime.calls.find((call) => call.action === "logs");
  assert.ok(logsCall?.action === "logs");
  assert.equal(logsCall.tail_lines, RUN_SERVICE_DEFAULT_TAIL_LINES);
  assert.equal(logsCall.tail_bytes, RUN_SERVICE_DEFAULT_TAIL_BYTES);
  const logsAtBottom = harness.component.render(50).join("\n");
  assert.match(logsAtBottom, /log line 40/);
  assert.match(logsAtBottom, /33-44 of 44/);
  assertWidths(harness.component.render(50), 50);

  harness.component.handleInput("\x1b[5~");
  const logsAfterPageUp = harness.component.render(50).join("\n");
  assert.match(logsAfterPageUp, /21-32 of 44/);
  harness.component.handleInput("\x1b[A");
  assert.match(harness.component.render(50).join("\n"), /20-31 of 44/);
  harness.component.handleInput("\x1b[6~");
  assert.match(harness.component.render(50).join("\n"), /32-43 of 44/);

  harness.component.handleInput("\x1b");
  assert.doesNotMatch(harness.component.render(80).join("\n"), /Logs ·/);
  harness.component.handleInput("s");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    runtime.calls.some(
      (call) => call.action === "stop" && call.service === "web",
    ),
  );
  assert.match(
    harness.component.render(100).join("\n"),
    /Service stop requested/,
  );

  harness.component.handleInput("q");
  assert.equal(harness.closes, 1);
});

test("services overlay disposal clears its refresh timer", async (t) => {
  const originalSetInterval = global.setInterval;
  let tick: (() => void) | undefined;
  global.setInterval = ((callback: () => void) => {
    tick = callback;
    return originalSetInterval(callback, 1000);
  }) as typeof setInterval;
  t.after(() => {
    global.setInterval = originalSetInterval;
  });
  const runtime = new FakeRuntime([service()]);
  const harness = createComponent(t, runtime);
  await harness.component.refresh();
  assert.ok(tick);
  harness.component.dispose();
  const callsAfterDispose = runtime.calls.length;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtime.calls.length, callsAfterDispose);
});
