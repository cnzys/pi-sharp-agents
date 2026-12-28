import assert from "node:assert/strict";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { createConnection } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import {
  RunServiceManager,
  type RunServiceManagerOptions,
  type RunServiceManagerStartResult,
  type RunServiceStartResult,
} from "../src/run-service-manager.ts";
import {
  RunServiceClient,
  RunServiceClientError,
} from "../src/run-service-client.ts";
import {
  RunServiceServer,
  type RunServiceManager as ServerManager,
  type RunServiceServerInfo,
} from "../src/run-service-server.ts";
import {
  launchSpecHash,
  normalizeLaunchSpec,
  parseRunServiceArguments,
  RUN_SERVICE_DEFAULT_TAIL_BYTES,
  RUN_SERVICE_DEFAULT_TAIL_LINES,
  RUN_SERVICE_MAX_TAIL_BYTES,
  RUN_SERVICE_MAX_TAIL_LINES,
  RunServiceParams,
  validateRunServiceArguments,
  type RunServiceStartInput,
} from "../src/run-service-tool.ts";

function tempDir(t: TestContext, prefix: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function writeScript(root: string, source: string): string {
  const script = path.join(root, "service.cjs");
  fs.writeFileSync(script, source, "utf8");
  return script;
}

function startInput(
  script: string,
  service = "api",
  overrides: Partial<RunServiceStartInput> = {},
): RunServiceStartInput {
  return {
    action: "start",
    service,
    command: [process.execPath, script],
    cwd: ".",
    ...overrides,
  };
}

function started(result: RunServiceManagerStartResult): RunServiceStartResult {
  assert.equal(result.action, "start");
  assert.ok(
    "taskId" in result,
    `Expected a successful start, got ${JSON.stringify(result)}`,
  );
  return result;
}

function failed(result: RunServiceManagerStartResult, code: string): void {
  assert.equal(result.action, "start");
  assert.ok(
    "code" in result,
    `Expected a failed start, got ${JSON.stringify(result)}`,
  );
  assert.equal(result.code, code);
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function linkDirectory(t: TestContext, target: string, link: string): void {
  try {
    fs.symlinkSync(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM")
      return t.skip("Directory symlink creation is not permitted");
    throw error;
  }
}

async function managerFixture(
  t: TestContext,
  options: {
    trustedProject?: boolean;
    source?: string;
    sessionId?: string;
  } = {},
): Promise<{ root: string; script: string; manager: RunServiceManager }> {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-run-service-unit-"),
  );
  const script = writeScript(
    root,
    options.source ??
      `
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(path.join(process.cwd(), "instances.log"), process.pid + "\\n");
process.stdout.write("service-ready\\n");
process.stderr.write("service-warning\\n");
setInterval(() => {}, 1000);
`,
  );
  const managerOptions: RunServiceManagerOptions = {
    projectRoot: root,
    trustedProject: options.trustedProject ?? true,
    sessionId: options.sessionId ?? "session-1",
  };
  const manager = new RunServiceManager(managerOptions);
  t.after(async () => {
    await manager.stopAll(3000);
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });
  return { root, script, manager };
}

async function waitForInstances(root: string, expected: number): Promise<void> {
  const file = path.join(root, "instances.log");
  await waitFor(
    () =>
      fs.existsSync(file) &&
      fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)
        .length === expected,
  );
}

async function waitForStatus(
  manager: RunServiceManager,
  service: string,
  status: "running" | "stopped",
): Promise<void> {
  await waitFor(async () => {
    const result = await manager.status(service);
    return "taskId" in result && result.status === status;
  });
}

test("run_service parameters serialize as a flat object schema", () => {
  const schema = JSON.parse(JSON.stringify(RunServiceParams)) as Record<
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
  assert.deepEqual(Object.keys(schema.properties as Record<string, unknown>), [
    "action",
    "service",
    "command",
    "cwd",
    "env",
    "port",
    "tail_lines",
    "tail_bytes",
  ]);
});

test("run_service validates action-specific arguments and applies log defaults", () => {
  const invalidInputs: Array<{ value: unknown; path: string }> = [
    { value: null, path: "$" },
    { value: [], path: "$" },
    { value: {}, path: "action" },
    { value: { action: "unknown" }, path: "action" },
    {
      value: { action: "start", command: [process.execPath], cwd: "." },
      path: "service",
    },
    {
      value: {
        action: "start",
        service: "bad name",
        command: [process.execPath],
        cwd: ".",
      },
      path: "service",
    },
    {
      value: { action: "start", service: "api", command: [], cwd: "." },
      path: "command",
    },
    {
      value: { action: "start", service: "api", command: [""], cwd: "." },
      path: "command[0]",
    },
    {
      value: { action: "start", service: "api", command: [process.execPath] },
      path: "cwd",
    },
    {
      value: {
        action: "start",
        service: "api",
        command: [process.execPath],
        cwd: ".",
        env: { BAD: 1 },
      },
      path: "env.BAD",
    },
    {
      value: {
        action: "start",
        service: "api",
        command: [process.execPath],
        cwd: ".",
        port: 65536,
      },
      path: "port",
    },
    {
      value: { action: "status", service: "api", command: [process.execPath] },
      path: "command",
    },
    {
      value: { action: "logs", service: "api", tail_lines: -1 },
      path: "tail_lines",
    },
    {
      value: {
        action: "logs",
        service: "api",
        tail_lines: RUN_SERVICE_MAX_TAIL_LINES + 1,
      },
      path: "tail_lines",
    },
    {
      value: {
        action: "logs",
        service: "api",
        tail_bytes: RUN_SERVICE_MAX_TAIL_BYTES + 1,
      },
      path: "tail_bytes",
    },
    { value: { action: "list", service: "api" }, path: "service" },
  ];
  for (const { value, path: expectedPath } of invalidInputs) {
    const result = validateRunServiceArguments(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    if (!result.ok)
      assert.ok(
        result.errors.some((error) => error.path === expectedPath),
        JSON.stringify(result.errors),
      );
  }

  const logs = parseRunServiceArguments({ action: "logs", service: "api" });
  assert.deepEqual(logs, {
    action: "logs",
    service: "api",
    tail_lines: RUN_SERVICE_DEFAULT_TAIL_LINES,
    tail_bytes: RUN_SERVICE_DEFAULT_TAIL_BYTES,
  });
  assert.throws(
    () => parseRunServiceArguments({ action: "stop", service: "bad name" }),
    /service/,
  );
});

test("launch spec hashes are deterministic and sensitive to every launch field", () => {
  const left = startInput("service.cjs", "api", {
    env: { B: "2", A: "1" },
    port: 3000,
  });
  const right = startInput("service.cjs", "api", {
    env: { A: "1", B: "2" },
    port: 3000,
  });
  const snapshot = structuredClone(left);
  const normalized = normalizeLaunchSpec(left);
  assert.deepEqual(Object.keys(normalized.env), ["A", "B"]);
  assert.deepEqual(left, snapshot);
  assert.match(launchSpecHash(left), /^[a-f0-9]{64}$/);
  assert.equal(launchSpecHash(left), launchSpecHash(right));
  assert.notEqual(
    launchSpecHash(left),
    launchSpecHash({ ...left, command: [...left.command, "--changed"] }),
  );
  assert.notEqual(
    launchSpecHash(left),
    launchSpecHash({ ...left, cwd: "other" }),
  );
  assert.notEqual(
    launchSpecHash(left),
    launchSpecHash({ ...left, env: { A: "1", B: "3" }, port: 3000 }),
  );
  assert.notEqual(
    launchSpecHash(left),
    launchSpecHash({ ...left, port: 3001 }),
  );
});

test("manager rejects starts from untrusted projects without creating runtime state", async (t) => {
  const { root, script, manager } = await managerFixture(t, {
    trustedProject: false,
  });
  failed(await manager.start(startInput(script)), "project_untrusted");
  const list = await manager.list();
  assert.ok("services" in list);
  assert.deepEqual(list.services, []);
  assert.equal(fs.existsSync(path.join(root, ".tmp", "run-services")), false);
});

test("manager rejects cwd values outside the project and non-directories", async (t) => {
  const { root, script, manager } = await managerFixture(t);
  const outside = tempDir(t, "sharp-run-service-outside-");
  failed(
    await manager.start(startInput(script, "outside", { cwd: outside })),
    "invalid_cwd",
  );
  const file = path.join(root, "not-a-directory.txt");
  fs.writeFileSync(file, "file", "utf8");
  failed(
    await manager.start(startInput(script, "file", { cwd: file })),
    "invalid_cwd",
  );
  const list = await manager.list();
  assert.ok("services" in list);
  assert.deepEqual(list.services, []);
});

test("manager rejects cwd symlinks and runtime-directory symlinks that escape the project", async (t) => {
  await t.test("cwd symlink", async (t) => {
    const { root, script, manager } = await managerFixture(t);
    const outside = tempDir(t, "sharp-run-service-link-target-");
    const link = path.join(root, "linked-cwd");
    linkDirectory(t, outside, link);
    failed(
      await manager.start(startInput(script, "linked", { cwd: "linked-cwd" })),
      "invalid_cwd",
    );
  });

  await t.test("runtime directory symlink", async (t) => {
    const { root, script, manager } = await managerFixture(t, {
      sessionId: "linked-session",
    });
    const outside = tempDir(t, "sharp-run-service-runtime-target-");
    const servicesRoot = path.join(root, ".tmp", "run-services");
    fs.mkdirSync(servicesRoot, { recursive: true });
    linkDirectory(t, outside, path.join(servicesRoot, "linked-session"));
    failed(await manager.start(startInput(script)), "runtime_path_escape");
  });
});

test("concurrent starts for one service create a single process and share its task", async (t) => {
  const { root, script, manager } = await managerFixture(t);
  const [first, second] = await Promise.all([
    manager.start(startInput(script)),
    manager.start(startInput(script)),
  ]);
  const firstStart = started(first);
  const secondStart = started(second);
  assert.equal(secondStart.taskId, firstStart.taskId);
  assert.equal(secondStart.launchHash, firstStart.launchHash);
  assert.equal(secondStart.stdoutPath, firstStart.stdoutPath);
  await waitForStatus(manager, "api", "running");
  await waitForInstances(root, 1);
});

test("an equivalent launch hash reuses the active service instance", async (t) => {
  const { root, script, manager } = await managerFixture(t);
  const first = started(
    await manager.start(startInput(script, "api", { env: { B: "2", A: "1" } })),
  );
  const second = started(
    await manager.start(startInput(script, "api", { env: { A: "1", B: "2" } })),
  );
  assert.equal(second.taskId, first.taskId);
  assert.equal(second.launchHash, first.launchHash);
  await waitForStatus(manager, "api", "running");
  await waitForInstances(root, 1);
});

test("a different launch hash for an active service returns service_conflict", async (t) => {
  const { root, script, manager } = await managerFixture(t);
  const first = started(await manager.start(startInput(script)));
  failed(
    await manager.start(
      startInput(script, "api", { env: { MODE: "different" } }),
    ),
    "service_conflict",
  );
  const status = await manager.status("api");
  assert.ok("taskId" in status);
  assert.equal(status.taskId, first.taskId);
  await waitForStatus(manager, "api", "running");
  await waitForInstances(root, 1);
});

test("start and stop are idempotent for the active task and unknown stops are harmless", async (t) => {
  const { script, manager } = await managerFixture(t);
  const input = startInput(script);
  const first = started(await manager.start(input));
  const again = started(await manager.start(input));
  assert.equal(again.taskId, first.taskId);
  await waitForStatus(manager, "api", "running");

  await manager.stop("api");
  await manager.stop("api");
  await waitForStatus(manager, "api", "stopped");
  const stopped = await manager.stop("api");
  assert.ok("taskId" in stopped);
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.taskId, first.taskId);
  const unknown = await manager.stop("missing");
  assert.equal(unknown.status, "unknown");
});

test("logs enforce line and byte tail limits, including zero limits", async (t) => {
  const source = `
process.stdout.write("one\\ntwo\\nthree\\n");
process.stderr.write("err-one\\nerr-two\\n");
setInterval(() => {}, 1000);
`;
  const { script, manager } = await managerFixture(t, { source });
  await manager.start(startInput(script));
  await waitFor(async () => {
    const result = await manager.logs("api", {
      tail_lines: 10,
      tail_bytes: 1000,
    });
    return (
      "output" in result &&
      result.output.includes("three") &&
      result.stderr.includes("err-two")
    );
  });

  const lines = await manager.logs("api", { tail_lines: 2, tail_bytes: 1000 });
  assert.ok("output" in lines);
  assert.equal(lines.stdout, "two\nthree\n");
  assert.equal(lines.stderr, "err-one\nerr-two\n");
  assert.equal(lines.output, "err-one\nerr-two\n");
  assert.equal(lines.truncated, true);

  const zero = await manager.logs("api", { tail_lines: 0, tail_bytes: 0 });
  assert.ok("output" in zero);
  assert.equal(zero.output, "");
  assert.equal(zero.stdout, "");
  assert.equal(zero.stderr, "");
  assert.equal(zero.truncated, true);

  const bytes = await manager.logs("api", { tail_lines: 100, tail_bytes: 4 });
  assert.ok("output" in bytes);
  assert.equal(bytes.output, "two\n");
  assert.equal(Buffer.byteLength(bytes.output, "utf8") <= 4, true);
  assert.equal(bytes.truncated, true);
});

test("service metadata records environment keys but never environment values", async (t) => {
  const { script, manager } = await managerFixture(t);
  const secret = "secret-value-that-must-not-be-persisted";
  const publicValue = "public-value-that-must-not-be-persisted";
  const result = started(
    await manager.start(
      startInput(script, "api", {
        env: { SECRET: secret, PUBLIC: publicValue },
      }),
    ),
  );
  await waitForStatus(manager, "api", "running");
  const metaPath = path.join(path.dirname(result.stdoutPath), "meta.json");
  let raw = "";
  await waitFor(() => {
    raw = fs.readFileSync(metaPath, "utf8");
    return JSON.parse(raw).status === "running";
  });
  const meta = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(meta.command, [process.execPath, script]);
  assert.deepEqual(meta.envKeys, ["PUBLIC", "SECRET"]);
  assert.equal("env" in meta, false);
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes(publicValue), false);
  if (process.platform !== "win32")
    assert.equal(meta.processGroupId, result.pid);
  else assert.equal(meta.processGroupId, undefined);
});

test("failed service metadata includes command and error without environment values", async (t) => {
  const source = "process.exit(7);\n";
  const { script, manager } = await managerFixture(t, { source });
  const secret = "failed-service-secret";
  const result = started(
    await manager.start(startInput(script, "api", { env: { SECRET: secret } })),
  );
  await waitFor(async () => {
    const status = await manager.status("api");
    return "taskId" in status && status.status === "failed";
  });
  const metaPath = path.join(path.dirname(result.stdoutPath), "meta.json");
  let raw = "";
  await waitFor(() => {
    raw = fs.readFileSync(metaPath, "utf8");
    const meta = JSON.parse(raw) as Record<string, unknown>;
    return meta.status === "failed" && typeof meta.error === "string";
  });
  const meta = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(meta.command, [process.execPath, script]);
  assert.match(String(meta.error), /以退出码 7 退出/);
  assert.deepEqual(meta.envKeys, ["SECRET"]);
  assert.equal(raw.includes(secret), false);
  if (process.platform !== "win32")
    assert.equal(meta.processGroupId, result.pid);
});

test("service processes do not inherit run-service endpoint or token credentials", async (t) => {
  const previousEndpoint = process.env.PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT;
  const previousToken = process.env.PI_SHARP_AGENTS_RUN_SERVICE_TOKEN;
  process.env.PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT = "http://127.0.0.1:1";
  process.env.PI_SHARP_AGENTS_RUN_SERVICE_TOKEN = "main-process-secret";
  t.after(() => {
    if (previousEndpoint === undefined)
      delete process.env.PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT;
    else process.env.PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT = previousEndpoint;
    if (previousToken === undefined)
      delete process.env.PI_SHARP_AGENTS_RUN_SERVICE_TOKEN;
    else process.env.PI_SHARP_AGENTS_RUN_SERVICE_TOKEN = previousToken;
  });
  const source = `
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(process.cwd(), "service-env.json"), JSON.stringify({
  endpoint: process.env.PI_SHARP_AGENTS_RUN_SERVICE_ENDPOINT ?? null,
  token: process.env.PI_SHARP_AGENTS_RUN_SERVICE_TOKEN ?? null,
  lowerEndpoint: process.env.pi_sharp_agents_run_service_endpoint ?? null,
  lowerToken: process.env.pi_sharp_agents_run_service_token ?? null
}));
setInterval(() => {}, 1000);
`;
  const { root, script, manager } = await managerFixture(t, { source });
  await manager.start(
    startInput(script, "api", {
      env: {
        pi_sharp_agents_run_service_endpoint: "http://service-supplied.invalid",
        pi_sharp_agents_run_service_token: "service-supplied-secret",
      },
    }),
  );
  const envPath = path.join(root, "service-env.json");
  await waitFor(() => fs.existsSync(envPath));
  assert.deepEqual(JSON.parse(fs.readFileSync(envPath, "utf8")), {
    endpoint: null,
    token: null,
    lowerEndpoint: null,
    lowerToken: null,
  });
});

test("stopAll stops every active service", async (t) => {
  const { script, manager } = await managerFixture(t);
  await Promise.all([
    manager.start(startInput(script, "alpha")),
    manager.start(startInput(script, "beta")),
  ]);
  await Promise.all([
    waitForStatus(manager, "alpha", "running"),
    waitForStatus(manager, "beta", "running"),
  ]);
  await manager.stopAll(3000);
  await Promise.all([
    waitForStatus(manager, "alpha", "stopped"),
    waitForStatus(manager, "beta", "stopped"),
  ]);
  const list = await manager.list();
  assert.ok("services" in list);
  assert.deepEqual(
    list.services.map((service) => service.status),
    ["stopped", "stopped"],
  );
});

test("win32 termination runs taskkill asynchronously and stops the service", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-run-service-win32-"),
  );
  const script = writeScript(
    root,
    `
const fs = require("node:fs");
const path = require("node:path");
fs.writeFileSync(path.join(process.cwd(), "ready.pid"), String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  const manager = new RunServiceManager({
    projectRoot: root,
    trustedProject: true,
    sessionId: "win32-session",
    platform: "win32",
  });
  t.after(async () => {
    await manager.stopAll(3000);
    fs.rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });
  started(await manager.start(startInput(script, "svc")));
  await waitForStatus(manager, "svc", "running");

  const startedAt = Date.now();
  const result = await manager.stop("svc");
  const elapsed = Date.now() - startedAt;
  assert.ok("taskId" in result, JSON.stringify(result));
  assert.equal(result.status, "stopping");
  assert.ok(elapsed < 500, `stop() blocked for ${elapsed}ms`);

  await waitFor(async () => {
    const list = await manager.list();
    return (
      "services" in list &&
      list.services.some(
        (service) => service.service === "svc" && service.status === "stopped",
      )
    );
  }, 3000);
});

interface HttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function sendHttp(
  info: RunServiceServerInfo,
  options: {
    method?: string;
    route?: string;
    token?: string | undefined;
    body?: string;
    chunked?: boolean;
    onRequest?: (request: ClientRequest) => void;
  },
): Promise<HttpResponse> {
  const url = new URL(options.route ?? "/list", info.endpoint);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        method: options.method ?? "GET",
        agent: false,
        headers: {
          accept: "application/json",
          ...(options.token === undefined
            ? {}
            : { authorization: `Bearer ${options.token}` }),
          ...(options.body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...(options.chunked ? { "transfer-encoding": "chunked" } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) =>
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
        );
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    options.onRequest?.(request);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function fakeManager(overrides: Partial<ServerManager> = {}): ServerManager {
  return {
    start: async () => ({ action: "start", service: "api", status: "running" }),
    stop: async (service) => ({ action: "stop", service, status: "stopped" }),
    status: async (service) => ({
      action: "status",
      service,
      status: "running",
    }),
    logs: async (service) => ({ action: "logs", service, output: "" }),
    list: async () => ({ action: "list", services: [] }),
    ...overrides,
  };
}

async function serverFixture(
  t: TestContext,
  manager: ServerManager,
): Promise<RunServiceServerInfo> {
  const server = new RunServiceServer(manager);
  const info = await server.listen();
  t.after(() => server.close());
  return info;
}

test("server advertises and accepts connections only on IPv4 loopback", async (t) => {
  const info = await serverFixture(t, fakeManager());
  const endpoint = new URL(info.endpoint);
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.ok(Number(endpoint.port) > 0);
  const externalAddress = Object.values(os.networkInterfaces())
    .flat()
    .find(
      (entry) =>
        entry !== undefined && entry.family === "IPv4" && !entry.internal,
    );
  if (externalAddress === undefined) return;
  const connected = await new Promise<boolean>((resolve) => {
    const socket = createConnection({
      host: externalAddress.address,
      port: Number(endpoint.port),
    });
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
  assert.equal(
    connected,
    false,
    `run-service server was reachable through ${externalAddress.address}`,
  );
});

test("server accepts the bearer token and rejects missing or incorrect tokens", async (t) => {
  let calls = 0;
  const info = await serverFixture(
    t,
    fakeManager({
      list: async () => {
        calls += 1;
        return { action: "list", services: [] };
      },
    }),
  );
  const accepted = await sendHttp(info, { token: info.token });
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { action: "list", services: [] });
  assert.equal(calls, 1);

  for (const token of [undefined, "wrong-token"]) {
    const rejected = await sendHttp(info, { token });
    assert.equal(rejected.status, 401);
    const payload = JSON.parse(rejected.body) as { error: { code: string } };
    assert.equal(payload.error.code, "unauthorized");
  }
  assert.equal(calls, 1);
});

test("server rejects oversized JSON bodies before calling the manager", async (t) => {
  let calls = 0;
  const info = await serverFixture(
    t,
    fakeManager({
      list: async () => {
        calls += 1;
        return { action: "list", services: [] };
      },
    }),
  );
  const response = await sendHttp(info, {
    method: "POST",
    route: "/start",
    token: info.token,
    body: JSON.stringify({ action: "start", padding: "x".repeat(70 * 1024) }),
    chunked: true,
  });
  assert.equal(response.status, 413);
  const payload = JSON.parse(response.body) as { error: { code: string } };
  assert.equal(payload.error.code, "request_body_too_large");
  assert.equal(calls, 0);
});

test("server returns validation errors for malformed JSON and invalid arguments", async (t) => {
  let calls = 0;
  const info = await serverFixture(
    t,
    fakeManager({
      start: async () => {
        calls += 1;
        return {};
      },
    }),
  );
  const malformed = await sendHttp(info, {
    method: "POST",
    route: "/start",
    token: info.token,
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.equal(
    (JSON.parse(malformed.body) as { error: { code: string } }).error.code,
    "invalid_json",
  );

  const invalid = await sendHttp(info, {
    method: "POST",
    route: "/start",
    token: info.token,
    body: JSON.stringify({
      action: "start",
      service: "bad service",
      command: [process.execPath],
      cwd: ".",
    }),
  });
  assert.equal(invalid.status, 400);
  const payload = JSON.parse(invalid.body) as {
    error: { code: string; errors?: unknown[] };
  };
  assert.equal(payload.error.code, "invalid_run_service_arguments");
  assert.ok(
    Array.isArray(payload.error.errors) && payload.error.errors.length > 0,
  );
  assert.equal(calls, 0);
});

test("client maps a closed main endpoint to main_unavailable", async (t) => {
  const server = new RunServiceServer(fakeManager());
  const info = await server.listen();
  await server.close();
  const client = new RunServiceClient({
    endpoint: info.endpoint,
    token: info.token,
    timeoutMs: 1000,
  });
  await assert.rejects(client.request({ action: "list" }), (error: unknown) => {
    assert.ok(error instanceof RunServiceClientError);
    assert.equal(error.code, "main_unavailable");
    return true;
  });
});

test("a disconnected client does not cancel an operation already accepted by the server", async (t) => {
  let accepted!: () => void;
  const acceptedPromise = new Promise<void>((resolve) => {
    accepted = resolve;
  });
  let complete!: (value: unknown) => void;
  const operation = new Promise<unknown>((resolve) => {
    complete = resolve;
  });
  let completed = false;
  void operation.then(() => {
    completed = true;
  });
  const manager = fakeManager({
    start: () => {
      accepted();
      return operation;
    },
  });
  const info = await serverFixture(t, manager);
  let request!: ClientRequest;
  const response = sendHttp(info, {
    method: "POST",
    route: "/start",
    token: info.token,
    body: JSON.stringify({
      action: "start",
      service: "api",
      command: [process.execPath, "service.cjs"],
      cwd: ".",
    }),
    onRequest: (value) => {
      request = value;
    },
  });
  void response.catch(() => {});
  await acceptedPromise;
  request.destroy();
  complete({ action: "start", service: "api", status: "running" });
  await operation;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(completed, true);
});
