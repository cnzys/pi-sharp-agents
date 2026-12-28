import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  RUN_SERVICE_ENDPOINT_ENV,
  RUN_SERVICE_STATUS_KEY,
  RUN_SERVICE_TOKEN_ENV,
  SUBAGENT_ENV,
} from "../src/constants.ts";
import sharpAgents from "../src/index.ts";
import {
  RunServiceClient,
  RunServiceClientError,
} from "../src/run-service-client.ts";
import runServiceExtension from "../src/run-service-extension.ts";
import { ServicesOverlayComponent } from "../src/run-service-ui.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type ExtensionMode = ExtensionContext["mode"];

interface RegisteredTool {
  name: string;
  parameters: unknown;
  renderCall?: unknown;
  renderResult?: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: ExtensionContext,
  ) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
    details: unknown;
  }>;
}

interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: ExtensionContext) => unknown;
}

function textOf(result: {
  content: Array<{ type: string; text?: string }>;
}): string {
  return result.content
    .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
    .join("\n");
}

function assertFlatObjectSchema(parameters: unknown): void {
  const schema = JSON.parse(JSON.stringify(parameters)) as Record<
    string,
    unknown
  >;
  assert.equal(schema.type, "object");
  assert.ok(Array.isArray(schema.required));
  assert.ok(schema.required.includes("action"));
  assert.equal("anyOf" in schema, false);
  assert.equal("oneOf" in schema, false);
  assert.equal("allOf" in schema, false);
  assert.equal("$ref" in schema, false);
}

function tempDir(t: TestContext, prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    }),
  );
  return directory;
}

function writeScript(root: string, source: string): string {
  const script = path.join(root, "service.cjs");
  fs.writeFileSync(script, source, "utf8");
  return script;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function successfulStart(details: unknown): { taskId: string; pid?: number } {
  assert.ok(typeof details === "object" && details !== null);
  const result = details as Record<string, unknown>;
  assert.equal(result.action, "start");
  assert.equal(typeof result.taskId, "string");
  if (result.pid !== undefined) assert.equal(typeof result.pid, "number");
  return result as { taskId: string; pid?: number };
}

async function waitForServiceStatus(
  client: RunServiceClient,
  service: string,
  status: "starting" | "running" | "stopping" | "stopped" | "failed",
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await client.request({ action: "status", service });
    if (
      result.action === "status" &&
      "status" in result &&
      result.status === status
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`service ${service} did not reach status ${status}`);
}

function createIndexHarness(
  t: TestContext,
  options: { mode?: ExtensionMode; hasUI?: boolean } = {},
) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-agents-run-service-entry-"),
  );
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const environmentKeys = [
    "PI_CODING_AGENT_DIR",
    SUBAGENT_ENV,
    RUN_SERVICE_ENDPOINT_ENV,
    RUN_SERVICE_TOKEN_ENV,
  ];
  const previous = new Map(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env[SUBAGENT_ENV];
  delete process.env[RUN_SERVICE_ENDPOINT_ENV];
  delete process.env[RUN_SERVICE_TOKEN_ENV];

  const handlers = new Map<string, Handler>();
  const tools = new Map<string, RegisteredTool>();
  const commands = new Map<string, RegisteredCommand>();
  const notifications: string[] = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  let sessionId = "session-one";
  const pi = {
    on: (event: string, handler: Handler) => {
      handlers.set(event, handler);
      return () => {};
    },
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, command: RegisteredCommand) => {
      commands.set(name, command);
    },
    registerEntryRenderer: () => {},
    appendEntry: () => {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    mode: options.mode ?? "print",
    hasUI: options.hasUI ?? false,
    isProjectTrusted: () => true,
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
    },
    modelRegistry: { getAvailable: () => [], getAll: () => [] },
    scopedModels: [],
    ui: {
      notify: (message: string) => notifications.push(message),
      setStatus: (key: string, text: string | undefined) =>
        statuses.push({ key, text }),
    },
  } as unknown as ExtensionContext;
  sharpAgents(pi);
  const invoke = async (name: string, event: unknown = { type: name }) => {
    const handler = handlers.get(name);
    assert.ok(handler, `missing handler: ${name}`);
    return await handler(event, ctx);
  };
  const tool = (name: string): RegisteredTool => {
    const registered = tools.get(name);
    assert.ok(registered, `missing tool: ${name}`);
    return registered;
  };
  t.after(async () => {
    try {
      await invoke("session_shutdown", {
        type: "session_shutdown",
        reason: "test-cleanup",
      });
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 20,
      });
    }
  });
  return {
    root,
    cwd,
    ctx,
    notifications,
    statuses,
    commands,
    tools,
    invoke,
    tool,
    command: (name: string): RegisteredCommand => {
      const registered = commands.get(name);
      assert.ok(registered, `missing command: ${name}`);
      return registered;
    },
    setMode: (mode: ExtensionMode) => {
      ctx.mode = mode;
    },
    setSessionId: (value: string) => {
      sessionId = value;
    },
  };
}

const LONG_RUNNING_SERVICE = `
fs.writeFileSync(require("node:path").join(process.cwd(), "service.pid"), String(process.pid));
setInterval(() => {}, 1000);
`;

test("main run_service registers a flat object parameter schema", (t) => {
  const harness = createIndexHarness(t);
  assertFlatObjectSchema(harness.tool("run_service").parameters);
});

test("Agent tool is registered at extension load so resumed history renders with its own renderer", (t) => {
  const harness = createIndexHarness(t);
  const agent = harness.tools.get("Agent");
  assert.ok(
    agent,
    "Agent tool must be registered before session_start binds the session",
  );
  assert.equal(typeof agent.renderCall, "function");
  assert.equal(typeof agent.renderResult, "function");
  const schema = JSON.parse(JSON.stringify(agent.parameters)) as {
    type?: unknown;
    properties?: Record<string, { type?: unknown }>;
  };
  assert.equal(schema.type, "object");
  assert.equal(schema.properties?.subagent_arr?.type, "array");
});

function trackIntervals(t: TestContext) {
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const active = new Set<ReturnType<typeof setInterval>>();
  let created = 0;
  let cleared = 0;
  global.setInterval = ((
    callback: Parameters<typeof setInterval>[0],
    delay?: number,
    ...args: any[]
  ) => {
    created++;
    const timer = originalSetInterval(callback, delay, ...args);
    active.add(timer);
    return timer;
  }) as typeof setInterval;
  global.clearInterval = ((timer: Parameters<typeof clearInterval>[0]) => {
    if (
      timer !== undefined &&
      active.delete(timer as ReturnType<typeof setInterval>)
    )
      cleared++;
    originalClearInterval(timer);
  }) as typeof clearInterval;
  t.after(() => {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  });
  return {
    get created() {
      return created;
    },
    get cleared() {
      return cleared;
    },
    get activeCount() {
      return active.size;
    },
  };
}

test(
  "status publishes zero and only running services, and refreshes after the main tool",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t);
    await harness.invoke("session_start", { type: "session_start" });
    assert.deepEqual(harness.statuses, [
      { key: RUN_SERVICE_STATUS_KEY, text: "0 serv" },
    ]);

    await harness
      .tool("run_service")
      .execute(
        "empty-list",
        { action: "list" },
        undefined,
        undefined,
        harness.ctx,
      );
    assert.equal(
      harness.statuses.length,
      1,
      "unchanged status text was published repeatedly",
    );

    const endpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
    const token = process.env[RUN_SERVICE_TOKEN_ENV];
    assert.ok(endpoint && token);
    const client = new RunServiceClient({ endpoint, token, timeoutMs: 1000 });
    const started = await client.request({
      action: "start",
      service: "web",
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      cwd: ".",
    });
    successfulStart(started);
    await waitForServiceStatus(client, "web", "running");

    await harness
      .tool("run_service")
      .execute(
        "after-http-start",
        { action: "status", service: "web" },
        undefined,
        undefined,
        harness.ctx,
      );
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: "1 serv",
    });

    await client.request({
      action: "start",
      service: "brief",
      command: [process.execPath, "-e", "process.exit(0)"],
      cwd: ".",
    });
    await waitForServiceStatus(client, "brief", "stopped");
    const statusCount = harness.statuses.length;
    await harness
      .tool("run_service")
      .execute(
        "running-only",
        { action: "list" },
        undefined,
        undefined,
        harness.ctx,
      );
    assert.equal(
      harness.statuses.length,
      statusCount,
      "stopped service changed the running count or repeated unchanged text",
    );

    await client.request({ action: "stop", service: "web" });
    await waitForServiceStatus(client, "web", "stopped");
    await harness
      .tool("run_service")
      .execute(
        "after-stop",
        { action: "list" },
        undefined,
        undefined,
        harness.ctx,
      );
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: "0 serv",
    });
  },
);

test(
  "TUI polling is cleared on runtime replacement and session shutdown",
  { timeout: 15_000 },
  async (t) => {
    const intervals = trackIntervals(t);
    const harness = createIndexHarness(t, { mode: "tui", hasUI: true });
    await harness.invoke("session_start", { type: "session_start" });
    assert.equal(intervals.created, 1);
    assert.equal(intervals.activeCount, 1);
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: "0 serv",
    });

    harness.setSessionId("session-two");
    await harness.invoke("session_start", {
      type: "session_start",
      reason: "new",
    });
    assert.equal(intervals.created, 2);
    assert.equal(intervals.cleared, 1);
    assert.equal(intervals.activeCount, 1);
    assert.ok(
      harness.statuses.some(
        (status) =>
          status.key === RUN_SERVICE_STATUS_KEY && status.text === undefined,
      ),
    );
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: "0 serv",
    });

    await harness.invoke("session_shutdown", {
      type: "session_shutdown",
      reason: "quit",
    });
    assert.equal(intervals.cleared, 2);
    assert.equal(intervals.activeCount, 0);
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: undefined,
    });
  },
);

test(
  "TUI polling observes service changes made through HTTP",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t, { mode: "tui", hasUI: true });
    await harness.invoke("session_start", { type: "session_start" });
    const endpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
    const token = process.env[RUN_SERVICE_TOKEN_ENV];
    assert.ok(endpoint && token);
    const client = new RunServiceClient({ endpoint, token, timeoutMs: 1000 });
    await client.request({
      action: "start",
      service: "web",
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      cwd: ".",
    });
    await waitForServiceStatus(client, "web", "running");
    const deadline = Date.now() + 3000;
    while (
      harness.statuses.at(-1)?.text !== "1 serv" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(harness.statuses.at(-1), {
      key: RUN_SERVICE_STATUS_KEY,
      text: "1 serv",
    });
  },
);

test(
  "session shutdown closes an active /serv overlay and clears both timers",
  { timeout: 15_000 },
  async (t) => {
    const intervals = trackIntervals(t);
    const harness = createIndexHarness(t, { mode: "tui", hasUI: true });
    await harness.invoke("session_start", { type: "session_start" });
    let overlay: ServicesOverlayComponent | undefined;
    let overlayOptions: { overlay?: boolean } | undefined;
    const theme = {
      fg: (_token: string, text: string) => text,
      style: (text: string) => text,
    } as unknown as Theme;
    harness.ctx.ui.custom = ((factory, options) =>
      new Promise<void>((resolve) => {
        overlay = factory(
          { requestRender: () => {} } as unknown as TUI,
          theme,
          new KeybindingsManager(TUI_KEYBINDINGS) as unknown as Parameters<
            typeof factory
          >[2],
          (() => resolve()) as Parameters<typeof factory>[3],
        ) as ServicesOverlayComponent;
        overlayOptions = options;
      })) as ExtensionContext["ui"]["custom"];
    const pending = harness.command("serv").handler("", harness.ctx);
    assert.ok(overlay);
    assert.equal(overlayOptions?.overlay, true);
    assert.equal(intervals.activeCount, 2);

    await harness.invoke("session_shutdown", {
      type: "session_shutdown",
      reason: "quit",
    });
    await pending;
    assert.equal(intervals.activeCount, 0);
  },
);

test(
  "non-TUI modes publish status without starting a polling timer",
  { timeout: 15_000 },
  async (t) => {
    for (const mode of ["print", "rpc", "json"] as const) {
      await t.test(mode, async (t) => {
        const intervals = trackIntervals(t);
        const harness = createIndexHarness(t, { mode, hasUI: mode === "rpc" });
        await harness.invoke("session_start", { type: "session_start" });
        assert.equal(intervals.created, 0);
        assert.deepEqual(harness.statuses.at(-1), {
          key: RUN_SERVICE_STATUS_KEY,
          text: "0 serv",
        });
        await harness.invoke("session_shutdown", {
          type: "session_shutdown",
          reason: "quit",
        });
        assert.deepEqual(harness.statuses.at(-1), {
          key: RUN_SERVICE_STATUS_KEY,
          text: undefined,
        });
      });
    }
  },
);

test("registers /serv but not /services", (t) => {
  const harness = createIndexHarness(t);
  assert.equal(
    harness.command("serv").description,
    "Inspect and manage run services in an interactive overlay",
  );
  assert.equal(harness.commands.has("services"), false);
});

test(
  "session_shutdown bounds cleanup and clears credentials for every lifecycle reason",
  { timeout: 30_000 },
  async (t) => {
    const harness = createIndexHarness(t);
    const script = writeScript(
      harness.root,
      `
const fs = require("node:fs");
${LONG_RUNNING_SERVICE}
`,
    );
    for (const reason of ["quit", "new", "resume", "fork", "reload"] as const) {
      await t.test(reason, async () => {
        await harness.invoke("session_start", { type: "session_start" });
        const endpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
        const token = process.env[RUN_SERVICE_TOKEN_ENV];
        assert.ok(
          endpoint && token,
          "session_start did not publish run-service credentials",
        );
        assert.equal(new URL(endpoint).hostname, "127.0.0.1");
        const client = new RunServiceClient({
          endpoint,
          token,
          timeoutMs: 1000,
        });
        assert.equal((await client.request({ action: "list" })).action, "list");

        const start = await harness
          .tool("run_service")
          .execute("start-service", {
            action: "start",
            service: "web",
            command: [process.execPath, script],
            cwd: ".",
          });
        const started = successfulStart(start.details);
        assert.equal(typeof started.pid, "number");

        const shutdownStartedAt = Date.now();
        await harness.invoke("session_shutdown", {
          type: "session_shutdown",
          reason,
        });
        assert.ok(
          Date.now() - shutdownStartedAt < 5000,
          `${reason} shutdown exceeded its bounded cleanup budget`,
        );
        assert.equal(process.env[RUN_SERVICE_ENDPOINT_ENV], undefined);
        assert.equal(process.env[RUN_SERVICE_TOKEN_ENV], undefined);
        await assert.rejects(
          client.request({ action: "list" }),
          (error: unknown) => {
            assert.ok(error instanceof RunServiceClientError);
            assert.equal(error.code, "main_unavailable");
            return true;
          },
        );
        assert.equal(
          pidAlive(started.pid!),
          false,
          `${reason} left the service process running`,
        );
      });
    }
  },
);

test(
  "repeated session_start replaces the old runtime and closes its listening port",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t);
    const script = writeScript(
      harness.root,
      `
const fs = require("node:fs");
${LONG_RUNNING_SERVICE}
`,
    );
    await harness.invoke("session_start", { type: "session_start" });
    const firstEndpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
    const firstToken = process.env[RUN_SERVICE_TOKEN_ENV];
    assert.ok(firstEndpoint && firstToken);
    const firstClient = new RunServiceClient({
      endpoint: firstEndpoint,
      token: firstToken,
      timeoutMs: 1000,
    });
    const firstStart = await harness
      .tool("run_service")
      .execute("first-start", {
        action: "start",
        service: "web",
        command: [process.execPath, script],
        cwd: ".",
      });
    const firstService = successfulStart(firstStart.details);
    assert.equal(typeof firstService.pid, "number");

    harness.setSessionId("session-two");
    await harness.invoke("session_start", { type: "session_start" });
    const secondEndpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
    const secondToken = process.env[RUN_SERVICE_TOKEN_ENV];
    assert.ok(secondEndpoint && secondToken);
    assert.notEqual(secondEndpoint, firstEndpoint);
    assert.notEqual(secondToken, firstToken);
    await assert.rejects(
      firstClient.request({ action: "list" }),
      (error: unknown) => {
        assert.ok(error instanceof RunServiceClientError);
        assert.equal(error.code, "main_unavailable");
        return true;
      },
    );
    assert.equal(
      pidAlive(firstService.pid!),
      false,
      "replaced runtime left its service process running",
    );
    const secondClient = new RunServiceClient({
      endpoint: secondEndpoint,
      token: secondToken,
      timeoutMs: 1000,
    });
    assert.equal(
      (await secondClient.request({ action: "list" })).action,
      "list",
    );
  },
);

test(
  "main run_service tool formats logs failures with code and message",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t);
    await harness.invoke("session_start", { type: "session_start" });
    const result = await harness.tool("run_service").execute("missing-logs", {
      action: "logs",
      service: "missing",
    });
    const text = textOf(result);
    assert.match(text, /code: not_found/);
    assert.match(text, /message: 本会话中不存在名为 "missing" 的 run service/);
    assert.doesNotMatch(text, /\(no output\)/);
    assert.equal(
      result.isError,
      undefined,
      "non-aborted failures must not be marked isError",
    );
  },
);

test(
  "main run_service tool returns an aborted result with isError when the signal aborts",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t);
    await harness.invoke("session_start", { type: "session_start" });
    const controller = new AbortController();
    const pending = harness
      .tool("run_service")
      .execute(
        "aborted-logs",
        { action: "logs", service: "missing" },
        controller.signal,
      );
    controller.abort();
    const result = await pending;
    assert.equal(result.isError, true);
    const details = result.details as {
      action?: string;
      status?: string;
      code?: string;
      message?: string;
    };
    assert.equal(details.action, "logs");
    assert.equal(details.status, "failed");
    assert.equal(details.code, "aborted");
    assert.equal(details.message, "run service 请求已被取消");
    assert.match(textOf(result), /code: aborted/);
  },
);

test(
  "serv command disposes the overlay when ui.custom rejects",
  { timeout: 15_000 },
  async (t) => {
    const intervals = trackIntervals(t);
    const harness = createIndexHarness(t, { mode: "tui", hasUI: true });
    await harness.invoke("session_start", { type: "session_start" });
    assert.equal(intervals.activeCount, 1);
    const theme = {
      fg: (_token: string, text: string) => text,
      style: (text: string) => text,
    } as unknown as Theme;
    harness.ctx.ui.custom = ((factory) => {
      factory(
        { requestRender: () => {} } as unknown as TUI,
        theme,
        new KeybindingsManager(TUI_KEYBINDINGS) as unknown as Parameters<
          typeof factory
        >[2],
        (() => {}) as Parameters<typeof factory>[3],
      );
      return Promise.reject(new Error("overlay failed"));
    }) as ExtensionContext["ui"]["custom"];
    await assert.rejects(
      harness.command("serv").handler("", harness.ctx) as Promise<unknown>,
      /overlay failed/,
    );
    assert.equal(
      intervals.activeCount,
      1,
      "the overlay timer must be cleared when ui.custom rejects",
    );
  },
);

test(
  "session_start reports initialization failures and keeps serving configuration_error",
  { timeout: 15_000 },
  async (t) => {
    const harness = createIndexHarness(t, { hasUI: true });
    harness.ctx.isProjectTrusted = () => {
      throw new Error("boom");
    };
    await harness.invoke("session_start", { type: "session_start" });
    assert.ok(
      harness.notifications.some((message) =>
        message.includes("Sharp Agents failed to initialize: boom"),
      ),
      `expected an initialization failure notification, got: ${JSON.stringify(harness.notifications)}`,
    );
    const result = await harness.tool("Agent").execute(
      "agent-after-init-failure",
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
      harness.ctx,
    );
    assert.equal(result.isError, true);
    const details = result.details as {
      results?: Array<{ error?: { kind?: string; message?: string } }>;
    };
    assert.equal(details.results?.[0]?.error?.kind, "configuration_error");
    assert.match(details.results?.[0]?.error?.message ?? "", /boom/);
    assert.match(textOf(result), /boom/);
  },
);

function createHangingServer(t: TestContext): Promise<string> {
  const server = http.createServer(() => {
    // 接受请求但从不响应，迫使调用方取消。
  });
  server.listen(0, "127.0.0.1");
  return new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address() as AddressInfo;
      t.after(async () => {
        server.closeAllConnections?.();
        await new Promise<void>((done) => server.close(() => done()));
      });
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

test(
  "RunServiceClient rejects with aborted and destroys the request when the signal aborts",
  { timeout: 15_000 },
  async (t) => {
    const endpoint = await createHangingServer(t);
    const client = new RunServiceClient({
      endpoint,
      token: "token",
      timeoutMs: 10_000,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const startedAt = Date.now();
    await assert.rejects(
      client.request({ action: "list" }, { signal: controller.signal }),
      (error: unknown) => {
        assert.ok(error instanceof RunServiceClientError);
        assert.equal(error.code, "aborted");
        assert.equal(error.message, "run service 请求已被取消");
        return true;
      },
    );
    assert.ok(
      Date.now() - startedAt < 500,
      "abort must settle well before the request timeout",
    );
  },
);

test(
  "RunServiceClient rejects immediately when given an already aborted signal",
  { timeout: 15_000 },
  async (t) => {
    const endpoint = await createHangingServer(t);
    const client = new RunServiceClient({
      endpoint,
      token: "token",
      timeoutMs: 10_000,
    });
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();
    await assert.rejects(
      client.request({ action: "list" }, { signal: controller.signal }),
      (error: unknown) => {
        assert.ok(error instanceof RunServiceClientError);
        assert.equal(error.code, "aborted");
        return true;
      },
    );
    assert.ok(Date.now() - startedAt < 500);
  },
);

function createCompanionHarness(t: TestContext) {
  const root = tempDir(t, "sharp-agents-run-service-companion-");
  const environmentKeys = [
    SUBAGENT_ENV,
    RUN_SERVICE_ENDPOINT_ENV,
    RUN_SERVICE_TOKEN_ENV,
  ];
  const previous = new Map(
    environmentKeys.map((key) => [key, process.env[key]]),
  );
  process.env[SUBAGENT_ENV] = "1";
  delete process.env[RUN_SERVICE_ENDPOINT_ENV];
  delete process.env[RUN_SERVICE_TOKEN_ENV];
  const tools: RegisteredTool[] = [];
  const pi = {
    registerTool: (tool: RegisteredTool) => tools.push(tool),
  } as unknown as ExtensionAPI;
  runServiceExtension(pi);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(tools.length, 1);
  return { root, tool: tools[0]! };
}

test(
  "companion run_service reports aborted when the request signal aborts",
  { timeout: 15_000 },
  async (t) => {
    const endpoint = await createHangingServer(t);
    const harness = createCompanionHarness(t);
    process.env[RUN_SERVICE_ENDPOINT_ENV] = endpoint;
    process.env[RUN_SERVICE_TOKEN_ENV] = "token";
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const startedAt = Date.now();
    const result = await harness.tool.execute(
      "companion-abort",
      { action: "list" },
      controller.signal,
    );
    assert.ok(
      Date.now() - startedAt < 500,
      "companion abort must settle well before the request timeout",
    );
    assert.equal(result.isError, true);
    const details = result.details as {
      error: { code: string; message: string };
    };
    assert.equal(details.error.code, "aborted");
    assert.equal(details.error.message, "run service 请求已被取消");
    assert.match(textOf(result), /"code":"aborted"/);
  },
);

test("companion run_service registers a flat object parameter schema", (t) => {
  const harness = createCompanionHarness(t);
  assertFlatObjectSchema(harness.tool.parameters);
});

test(
  "companion reports main_unavailable without spawning when credentials are incomplete",
  { timeout: 15_000 },
  async (t) => {
    for (const scenario of [
      "neither",
      "endpoint-only",
      "token-only",
    ] as const) {
      await t.test(scenario, async (t) => {
        const harness = createCompanionHarness(t);
        if (scenario !== "neither")
          process.env[RUN_SERVICE_ENDPOINT_ENV] = "http://127.0.0.1:1";
        if (scenario !== "neither")
          process.env[RUN_SERVICE_TOKEN_ENV] = "token";
        if (scenario === "endpoint-only")
          delete process.env[RUN_SERVICE_TOKEN_ENV];
        if (scenario === "token-only")
          delete process.env[RUN_SERVICE_ENDPOINT_ENV];
        const marker = path.join(harness.root, "spawned.marker");
        const result = await harness.tool.execute("companion-start", {
          action: "start",
          service: "web",
          command: [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`,
          ],
          cwd: ".",
        });
        assert.equal(result.isError, true);
        assert.match(textOf(result), /"code":"main_unavailable"/);
        const details = result.details as { error: { code: string } };
        assert.equal(details.error.code, "main_unavailable");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(
          fs.existsSync(marker),
          false,
          "companion spawned a local service process",
        );
      });
    }
  },
);
