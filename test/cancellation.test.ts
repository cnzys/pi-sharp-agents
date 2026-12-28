import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import { PiProcessExecutor } from "../src/process-executor.ts";
import { createRun } from "../src/run-record.ts";
import { SessionStore } from "../src/session-store.ts";
import type { AgentDefinition } from "../src/types.ts";

const RUN_REAL_PI = process.env.SHARP_AGENTS_REAL_PI_TESTS !== "0";

test(
  "real Pi child: abort terminates a running process and preserves its status",
  { skip: !RUN_REAL_PI, timeout: 60_000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-cancel-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousMarker = process.env.PI_SHARP_AGENTS_SUBAGENT;
    const previousScript = process.argv[1];
    try {
      const agentDir = path.join(root, "agent");
      const cwd = path.join(root, "workspace");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      const fixturePath = fileURLToPath(
        new URL("./fixtures/faux-provider.ts", import.meta.url),
      );
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        `${JSON.stringify({ extensions: [fixturePath] })}\n`,
      );
      const paths = getConfigPaths(cwd, agentDir);
      fs.mkdirSync(path.dirname(paths.userConfig), { recursive: true });
      fs.writeFileSync(
        paths.userConfig,
        `[subagent]\nextensions = [${JSON.stringify(fixturePath)}]\n`,
      );
      const config = loadConfiguration(cwd, { agentDir }).snapshot;
      assert.ok(config);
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

      const definition: AgentDefinition = {
        name: "explore",
        description: "cancellation test",
        tools: ["read"],
        systemPrompt: "Read-only cancellation test agent",
        source: "built-in",
        filePath: "built-in",
        ignoredDirectives: [],
      };
      const store = new SessionStore(config.paths.storageRoot);
      const record = store.createRecord({
        parentSessionId: "cancel-parent",
        label: "slow-task",
        definition,
        model: "sharp-test/model-a",
        thinking: "low",
        contextWindow: 128000,
        cwd,
        projectTrusted: false,
      });
      const run = createRun(
        record,
        "create",
        "SLOW_RESPONSE: wait for the controlled response",
      );
      const executor = new PiProcessExecutor();
      const controller = new AbortController();
      const pending = executor.execute(
        {
          record,
          run,
          prompt: run.prompt,
          extensions: config.subagentExtensions,
          timeoutSec: 30,
        },
        controller.signal,
      );
      const deadline = Date.now() + 10_000;
      let started = false;
      while (Date.now() < deadline) {
        if (run.diagnosticPath && fs.existsSync(run.diagnosticPath)) {
          const events = fs.readFileSync(run.diagnosticPath, "utf8");
          if (events.includes('"type":"agent_start"')) {
            started = true;
            break;
          }
        }
        await delay(50);
      }
      assert.equal(
        started,
        true,
        "The child did not emit agent_start before the deadline",
      );
      controller.abort();
      const result = await pending;
      assert.equal(result.status, "aborted");
      assert.equal(result.error?.kind, "aborted");
      assert.equal(executor.activeCount(), 0);
      assert.ok(result.diagnosticPath && fs.existsSync(result.diagnosticPath));
    } finally {
      if (previousAgentDir === undefined)
        delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousMarker === undefined)
        delete process.env.PI_SHARP_AGENTS_SUBAGENT;
      else process.env.PI_SHARP_AGENTS_SUBAGENT = previousMarker;
      if (previousScript === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previousScript;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
