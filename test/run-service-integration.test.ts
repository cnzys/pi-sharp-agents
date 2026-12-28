import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";
import { RunServiceClient } from "../src/run-service-client.ts";
import { RunServiceRuntime } from "../src/run-service-runtime.ts";
import type {
  RunServiceAction,
  RunServiceInput,
} from "../src/run-service-tool.ts";

interface DetailedResult {
  action: RunServiceAction;
  service?: string;
  status?: string;
  taskId?: string;
  pid?: number;
  launchHash?: string;
  stdoutPath?: string;
  stderrPath?: string;
  stdout?: string;
  stderr?: string;
  output?: string;
  services?: Array<{ status?: string; taskId?: string }>;
}

function tempDir(
  t: TestContext,
  prefix: string,
  beforeCleanup?: () => Promise<void>,
): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    await beforeCleanup?.();
    fs.rmSync(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 20,
    });
  });
  return directory;
}

function writeScript(root: string, name: string, source: string): string {
  const script = path.join(root, name);
  fs.writeFileSync(script, source, "utf8");
  return script;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function request(
  client: RunServiceClient,
  input: RunServiceInput,
): Promise<DetailedResult> {
  return (await client.request(input)) as DetailedResult;
}

function successfulStart(
  result: DetailedResult,
): asserts result is DetailedResult & { taskId: string; pid?: number } {
  assert.equal(result.action, "start");
  assert.equal(typeof result.taskId, "string", JSON.stringify(result));
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawnSync(
      path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "taskkill.exe",
      ),
      ["/PID", String(pid), "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
        timeout: 3000,
      },
    );
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // 进程组可能已经不存在。
  }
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

const HTTP_SERVICE_SOURCE = `
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const server = http.createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/plain" });
  response.end("sharp-run-service-ok");
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  fs.writeFileSync(path.join(process.cwd(), "ready.json"), JSON.stringify({ port: address.port, pid: process.pid }));
  process.stdout.write("HTTP_READY " + address.port + "\\n");
  process.stderr.write("HTTP_STDERR_READY\\n");
});
setInterval(() => {}, 1000);
`;

test(
  "real service state and logs are shared by the main runtime and multiple clients",
  { timeout: 15_000 },
  async (t) => {
    let runtime: RunServiceRuntime | undefined;
    const root = tempDir(t, "sharp-run-service-integration-", async () => {
      await runtime?.shutdown();
    });
    const script = writeScript(root, "http-service.cjs", HTTP_SERVICE_SOURCE);
    runtime = new RunServiceRuntime({
      projectRoot: root,
      trustedProject: true,
      sessionId: "shared-session",
    });
    const info = await runtime.start();
    const firstClient = new RunServiceClient({
      endpoint: info.endpoint,
      token: info.token,
    });
    const secondClient = new RunServiceClient({
      endpoint: info.endpoint,
      token: info.token,
    });
    const start = await request(firstClient, {
      action: "start",
      service: "web",
      command: [process.execPath, script],
      cwd: ".",
    });
    successfulStart(start);

    await waitFor(() => fs.existsSync(path.join(root, "ready.json")));
    const ready = JSON.parse(
      fs.readFileSync(path.join(root, "ready.json"), "utf8"),
    ) as { port: number; pid: number };
    assert.equal(ready.pid, start.pid);
    const response = await fetch(`http://127.0.0.1:${ready.port}/`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "sharp-run-service-ok");

    const mainStatus = await runtime.execute({
      action: "status",
      service: "web",
    });
    assert.ok("taskId" in mainStatus);
    assert.equal(mainStatus.taskId, start.taskId);
    const secondStatus = await request(secondClient, {
      action: "status",
      service: "web",
    });
    assert.equal(secondStatus.taskId, start.taskId);
    assert.equal(secondStatus.pid, start.pid);

    await waitFor(async () => {
      const logs = await request(secondClient, {
        action: "logs",
        service: "web",
      });
      return (
        logs.output?.includes("HTTP_READY") === true &&
        logs.stderr?.includes("HTTP_STDERR_READY") === true
      );
    });
    const mainLogs = await runtime.execute({
      action: "logs",
      service: "web",
      tail_lines: 100,
      tail_bytes: 50_000,
    });
    assert.ok("output" in mainLogs);
    assert.match(mainLogs.output, /HTTP_READY/);
    const secondList = await request(secondClient, { action: "list" });
    assert.equal(secondList.action, "list");
    assert.equal(secondList.services?.[0]?.status, "running");

    const stopped = await request(firstClient, {
      action: "stop",
      service: "web",
    });
    assert.equal(stopped.action, "stop");
    await waitFor(async () => {
      const status = await request(secondClient, {
        action: "status",
        service: "web",
      });
      return status.action === "status" && status.status === "stopped";
    });
    const mainList = await runtime.execute({ action: "list" });
    assert.ok("services" in mainList);
    assert.equal(mainList.services[0]?.status, "stopped");
    assert.equal(mainList.services[0]?.taskId, start.taskId);
  },
);

test(
  "long-running service output goes to log files instead of the host process pipes",
  { timeout: 15_000 },
  async (t) => {
    const root = tempDir(t, "sharp-run-service-pipes-");
    const serviceScript = writeScript(
      root,
      "pipe-service.cjs",
      `
process.stdout.write("SERVICE_STDOUT_MARKER\\n");
process.stderr.write("SERVICE_STDERR_MARKER\\n");
setInterval(() => {}, 1000);
`,
    );
    const runtimePath = fileURLToPath(
      new URL("../src/run-service-runtime.ts", import.meta.url),
    );
    const hostScript = writeScript(
      root,
      "pipe-host.mjs",
      `
import { RunServiceRuntime } from ${JSON.stringify(pathToFileURL(runtimePath).href)};
const runtime = new RunServiceRuntime({ projectRoot: process.argv[2], trustedProject: true, sessionId: "pipe-session" });
await runtime.start();
const result = await runtime.execute({
  action: "start",
  service: "pipes",
  command: [process.execPath, process.argv[3]],
  cwd: "."
});
if (!("taskId" in result)) throw new Error(JSON.stringify(result));
const deadline = Date.now() + 5000;
let logs;
while (Date.now() < deadline) {
  logs = await runtime.execute({ action: "logs", service: "pipes", tail_lines: 100, tail_bytes: 50000 });
  if ("output" in logs && logs.stdout?.includes("SERVICE_STDOUT_MARKER") && logs.stderr?.includes("SERVICE_STDERR_MARKER")) break;
  await new Promise((resolve) => setTimeout(resolve, 10));
}
process.stdout.write(JSON.stringify({ result }) + "\\n");
await runtime.shutdown();
`,
    );

    const tsxLoader = pathToFileURL(
      fileURLToPath(import.meta.resolve("tsx")),
    ).href;
    const child = spawn(
      process.execPath,
      ["--import", tsxLoader, hostScript, root, serviceScript],
      {
        cwd: root,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const exit = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const outcome = await exit;
    assert.equal(outcome.code, 0, `stdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.equal(stderr, "");
    assert.equal(stdout.includes("SERVICE_STDOUT_MARKER"), false);
    assert.equal(stdout.includes("SERVICE_STDERR_MARKER"), false);
    const payload = JSON.parse(stdout.trim()) as { result: DetailedResult };
    successfulStart(payload.result);
    assert.equal(typeof payload.result.stdoutPath, "string");
    assert.equal(typeof payload.result.stderrPath, "string");
    assert.match(
      fs.readFileSync(payload.result.stdoutPath!, "utf8"),
      /SERVICE_STDOUT_MARKER/,
    );
    assert.match(
      fs.readFileSync(payload.result.stderrPath!, "utf8"),
      /SERVICE_STDERR_MARKER/,
    );
  },
);

const PROCESS_TREE_SOURCE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");
const role = process.argv[2];
const root = process.cwd();
if (role === "child") {
  fs.writeFileSync(path.join(root, "child.pid"), String(process.pid));
  setInterval(() => fs.appendFileSync(path.join(root, "child.heartbeat"), "."), 25);
} else {
  spawn(process.execPath, [__filename, "child"], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, "root.pid"), String(process.pid));
  setInterval(() => fs.appendFileSync(path.join(root, "root.heartbeat"), "."), 25);
}
setInterval(() => {}, 1000);
`;

async function verifyProcessTreeCleanup(t: TestContext): Promise<void> {
  let runtime: RunServiceRuntime | undefined;
  let rootPid: number | undefined;
  let childPid: number | undefined;
  const root = tempDir(t, "sharp-run-service-tree-", async () => {
    try {
      await runtime?.shutdown();
    } finally {
      if (rootPid !== undefined) killTree(rootPid);
      if (childPid !== undefined && pidAlive(childPid)) {
        if (process.platform === "win32") killTree(childPid);
        else process.kill(childPid, "SIGKILL");
      }
    }
  });
  const script = writeScript(root, "process-tree.cjs", PROCESS_TREE_SOURCE);
  runtime = new RunServiceRuntime({
    projectRoot: root,
    trustedProject: true,
    sessionId: "tree-session",
  });
  const info = await runtime.start();
  const client = new RunServiceClient({
    endpoint: info.endpoint,
    token: info.token,
  });
  const start = await request(client, {
    action: "start",
    service: "tree",
    command: [process.execPath, script, "root"],
    cwd: ".",
  });
  successfulStart(start);
  rootPid = start.pid;
  await waitFor(
    () =>
      fs.existsSync(path.join(root, "root.pid")) &&
      fs.existsSync(path.join(root, "child.pid")),
  );
  rootPid = Number(fs.readFileSync(path.join(root, "root.pid"), "utf8"));
  childPid = Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"));
  assert.equal(rootPid, start.pid);
  assert.notEqual(childPid, rootPid);
  await waitFor(
    () =>
      fs.existsSync(path.join(root, "root.heartbeat")) &&
      fs.existsSync(path.join(root, "child.heartbeat")),
  );

  await request(client, { action: "stop", service: "tree" });
  await waitFor(async () => {
    const status = await request(client, { action: "status", service: "tree" });
    return status.action === "status" && status.status === "stopped";
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const rootHeartbeat = path.join(root, "root.heartbeat");
  const childHeartbeat = path.join(root, "child.heartbeat");
  const rootSize = fs.statSync(rootHeartbeat).size;
  const childSize = fs.statSync(childHeartbeat).size;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(
    fs.statSync(rootHeartbeat).size,
    rootSize,
    "root service heartbeat continued after stop",
  );
  assert.equal(
    fs.statSync(childHeartbeat).size,
    childSize,
    "descendant heartbeat continued after stop",
  );
  assert.equal(pidAlive(rootPid), false, "root service process is still alive");
}

test(
  "Windows taskkill stops the service process tree",
  { skip: process.platform !== "win32", timeout: 15_000 },
  verifyProcessTreeCleanup,
);
test(
  "POSIX process-group stop terminates service descendants",
  { skip: process.platform === "win32", timeout: 15_000 },
  verifyProcessTreeCleanup,
);

const SIGTERM_IGNORING_CHILD_SOURCE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");
const root = process.cwd();
if (process.argv[2] === "child") {
  process.on("SIGTERM", () => fs.appendFileSync(path.join(root, "sigterm-ignored"), "."));
  fs.writeFileSync(path.join(root, "child.pid"), String(process.pid));
  setInterval(() => fs.appendFileSync(path.join(root, "child.heartbeat"), "."), 25);
} else {
  spawn(process.execPath, [__filename, "child"], { stdio: "ignore" });
  fs.writeFileSync(path.join(root, "root.pid"), String(process.pid));
  setInterval(() => fs.appendFileSync(path.join(root, "root.heartbeat"), "."), 25);
}
setInterval(() => {}, 1000);
`;

test(
  "POSIX cleanup kills SIGTERM-ignoring descendants after the root exits",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    let runtime: RunServiceRuntime | undefined;
    let rootPid: number | undefined;
    let childPid: number | undefined;
    const root = tempDir(t, "sharp-run-service-sigterm-", async () => {
      try {
        await runtime?.shutdown();
      } finally {
        if (rootPid !== undefined) killTree(rootPid);
        if (childPid !== undefined && pidAlive(childPid))
          process.kill(childPid, "SIGKILL");
      }
    });
    const script = writeScript(
      root,
      "sigterm-tree.cjs",
      SIGTERM_IGNORING_CHILD_SOURCE,
    );
    runtime = new RunServiceRuntime({
      projectRoot: root,
      trustedProject: true,
      sessionId: "sigterm-session",
    });
    const info = await runtime.start();
    const client = new RunServiceClient({
      endpoint: info.endpoint,
      token: info.token,
    });
    const start = await request(client, {
      action: "start",
      service: "tree",
      command: [process.execPath, script, "root"],
      cwd: ".",
    });
    successfulStart(start);
    rootPid = start.pid;
    await waitFor(
      () =>
        fs.existsSync(path.join(root, "root.pid")) &&
        fs.existsSync(path.join(root, "child.pid")),
    );
    rootPid = Number(fs.readFileSync(path.join(root, "root.pid"), "utf8"));
    childPid = Number(fs.readFileSync(path.join(root, "child.pid"), "utf8"));
    await waitFor(() => fs.existsSync(path.join(root, "child.heartbeat")));

    await request(client, { action: "stop", service: "tree" });
    await waitFor(async () => {
      const status = await request(client, {
        action: "status",
        service: "tree",
      });
      return status.action === "status" && status.status === "stopped";
    });
    assert.equal(
      pidAlive(rootPid),
      false,
      "root service process is still alive",
    );
    await waitFor(() => fs.existsSync(path.join(root, "sigterm-ignored")));

    const shutdownStartedAt = Date.now();
    await runtime.shutdown();
    assert.ok(
      Date.now() - shutdownStartedAt < 5000,
      "runtime shutdown did not finish bounded process-group cleanup",
    );
    const heartbeat = path.join(root, "child.heartbeat");
    await waitFor(() => {
      const before = fs.statSync(heartbeat).size;
      return new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(fs.statSync(heartbeat).size === before), 100);
      });
    }, 3000);
  },
);

test(
  "shutdown racing an in-progress start does not leave an unmanaged process",
  { timeout: 15_000 },
  async (t) => {
    let runtime: RunServiceRuntime | undefined;
    const root = tempDir(t, "sharp-run-service-start-race-", async () => {
      await runtime?.shutdown();
      const instancesPath = path.join(root, "instances.log");
      if (fs.existsSync(instancesPath)) {
        for (const entry of fs
          .readFileSync(instancesPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)) {
          const pid = Number(entry);
          if (Number.isInteger(pid) && pidAlive(pid)) killTree(pid);
        }
      }
    });
    const script = writeScript(
      root,
      "race-service.cjs",
      `
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(path.join(process.cwd(), "instances.log"), process.pid + "\\n");
setInterval(() => {}, 1000);
`,
    );
    runtime = new RunServiceRuntime({
      projectRoot: root,
      trustedProject: true,
      sessionId: "race-session",
    });
    await runtime.start();
    const starting = runtime.execute({
      action: "start",
      service: "race",
      command: [process.execPath, script],
      cwd: ".",
    });
    const shuttingDown = runtime.shutdown();
    const result = await starting;
    await shuttingDown;
    assert.ok("code" in result, JSON.stringify(result));
    assert.equal(result.code, "shutting_down");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      fs.existsSync(path.join(root, "instances.log")),
      false,
      "a service was spawned after shutdown began",
    );
  },
);
