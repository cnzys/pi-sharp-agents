import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const RUN_REAL_PI = process.env.SHARP_AGENTS_REAL_PI_TESTS !== "0";

function terminateHostAndDescendants(rootPid: number): void {
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(rootPid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    const output = execFileSync("ps", ["-eo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
    });
    const rows = output
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter((parts) => parts.length === 3 && parts.every(Number.isFinite))
      .map(([pid, ppid, pgid]) => ({ pid: pid!, ppid: ppid!, pgid: pgid! }));
    const children = new Map<number, number[]>();
    for (const row of rows) {
      const siblings = children.get(row.ppid) ?? [];
      siblings.push(row.pid);
      children.set(row.ppid, siblings);
    }
    const descendants = new Set<number>([rootPid]);
    const pending = [rootPid];
    while (pending.length > 0) {
      const parent = pending.shift()!;
      for (const child of children.get(parent) ?? []) {
        if (descendants.has(child)) continue;
        descendants.add(child);
        pending.push(child);
      }
    }
    const processGroups = new Set(
      rows.filter((row) => descendants.has(row.pid)).map((row) => row.pgid),
    );
    // 先杀子进程组再杀宿主组。每个生产 subagent 都有自己的组，
    // 只杀宿主组不够。
    for (const pgid of processGroups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  } catch {
    try {
      process.kill(-rootPid, "SIGKILL");
    } catch {
      // 宿主可能已经退出。
    }
  }
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function runPi(
  cliPath: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) terminateHostAndDescendants(child.pid);
      else child.kill("SIGKILL");
    }, 90_000);
    child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut && child.pid) terminateHostAndDescendants(child.pid);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test(
  "real Pi host: the main model calls Agent and receives a persistent child result",
  { skip: !RUN_REAL_PI, timeout: 120_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-e2e-"));
    try {
      const agentDir = path.join(root, "agent");
      const cwd = path.join(root, "workspace");
      const parentSessions = path.join(root, "parent-sessions");
      fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(path.join(agentDir, "sharp-agents"), { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "sharp-agents", "model_pool.toml"),
        `[models."model-a-low"]
model = "sharp-test/model-a"
thinking = "low"
level = "M0"
label = "model-a-low"
`,
      );
      const fixturePath = fileURLToPath(
        new URL("./fixtures/faux-provider.ts", import.meta.url),
      );
      const extensionPath = fileURLToPath(
        new URL("../src/index.ts", import.meta.url),
      );
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        `${JSON.stringify({ extensions: [fixturePath] })}\n`,
      );
      fs.writeFileSync(
        path.join(agentDir, "sharp-agents", "config.toml"),
        `[subagent]\nextensions = [${JSON.stringify(fixturePath)}]\n`,
      );
      fs.writeFileSync(
        path.join(agentDir, "agents", "marker.md"),
        "---\nname: marker\ndescription: E2E marker agent\n---\n\nUNIQUE_AGENT_ADDENDUM\n",
      );
      const packageEntry = fileURLToPath(
        import.meta.resolve("@earendil-works/pi-coding-agent"),
      );
      const cliPath = path.join(path.dirname(packageEntry), "bundle", "cli.js");
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
      };
      delete childEnv.PI_SHARP_AGENTS_SUBAGENT;
      const result = await runPi(
        cliPath,
        [
          "--agent-dir",
          agentDir,
          "--offline",
          "-e",
          extensionPath,
          "--mode",
          "json",
          "-p",
          "--session-dir",
          parentSessions,
          "--session-id",
          "main-e2e",
          "--model",
          "sharp-test/model-a",
          "--thinking",
          "low",
          "--tools",
          "Agent",
          "DELEGATE_VIA_TOOL",
        ],
        cwd,
        childEnv,
      );
      assert.equal(
        result.code,
        0,
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
      const events = result.stdout
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, any>);
      const agentEnd = events.find(
        (event) =>
          event.type === "tool_execution_end" && event.toolName === "Agent",
      );
      assert.ok(agentEnd, `No Agent result in ${result.stdout}`);
      assert.equal(agentEnd.isError, false, JSON.stringify(agentEnd));
      const run = agentEnd.result.details.results[0];
      assert.equal(run.status, "completed");
      assert.equal(run.agentType, "marker");
      assert.equal(run.runIndex, 1);
      assert.equal(run.label, "Run E2E child task");
      assert.match(run.output, /UNIQUE_AGENT_ADDENDUM/);
      assert.match(run.output, /CHILD_TOOLS=/);
      assert.match(run.output, /restriction=true/);
      const rawTools = run.output.match(/CHILD_TOOLS=([^;]*)/)?.[1];
      assert.ok(rawTools, `Missing CHILD_TOOLS in ${run.output}`);
      const childTools = rawTools.split(",").filter(Boolean);
      assert.ok(childTools.length > 0, `Empty CHILD_TOOLS in ${run.output}`);
      assert.ok(
        childTools.includes("read"),
        `Missing positive control read in ${run.output}`,
      );
      assert.ok(
        childTools.includes("mcp__fixture__probe"),
        `Missing MCP-prefixed probe in ${run.output}`,
      );

      const rawFixtureRegistered = run.output.match(
        /fixture_registered=([^;]*)/,
      )?.[1];
      assert.notEqual(
        rawFixtureRegistered,
        undefined,
        `Missing fixture_registered in ${run.output}`,
      );
      const fixtureRegistered = (rawFixtureRegistered ?? "")
        .split(",")
        .filter(Boolean);
      for (const tool of [
        "Agent",
        "subagent",
        "SubagentWorkflow",
        "steer_subagent",
        "send_subagent_message",
      ]) {
        assert.ok(
          fixtureRegistered.includes(tool),
          `Fixture did not register ${tool} in child: ${run.output}`,
        );
      }
      for (const tool of [
        "Agent",
        "subagent",
        "SubagentWorkflow",
        "steer_subagent",
        "send_subagent_message",
      ]) {
        assert.equal(
          childTools.includes(tool),
          false,
          `Unexpected child tool ${tool}: ${run.output}`,
        );
      }
      assert.ok(agentEnd.result.usage?.output > 0);
      assert.ok(run.sessionFile && fs.existsSync(run.sessionFile));
      assert.ok(
        fs.existsSync(
          path.join(
            agentDir,
            "sharp-agents",
            "sessions",
            "main-e2e",
            "agents",
            run.agentId,
            "record.json",
          ),
        ),
      );
      assert.ok(
        events.some(
          (event) =>
            event.type === "entry_appended" &&
            event.entry?.type === "custom" &&
            event.entry.customType === "sharp-agents/agent",
        ),
      );
      const finalAssistant = events
        .filter(
          (event) =>
            event.type === "message_end" && event.message?.role === "assistant",
        )
        .at(-1);
      assert.ok(finalAssistant);
      const finalText = finalAssistant.message.content
        .filter((part: Record<string, unknown>) => part.type === "text")
        .map((part: { text: string }) => part.text)
        .join("");
      assert.match(finalText, /E2E_DONE/);
      assert.match(finalText, /tools=.*\bAgent\b/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
