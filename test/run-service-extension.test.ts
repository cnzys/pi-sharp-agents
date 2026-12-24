import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	RUN_SERVICE_ENDPOINT_ENV,
	RUN_SERVICE_TOKEN_ENV,
	SUBAGENT_ENV,
} from "../src/constants.ts";
import sharpAgents from "../src/index.ts";
import { RunServiceClient, RunServiceClientError } from "../src/run-service-client.ts";
import runServiceExtension from "../src/run-service-extension.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface RegisteredTool {
	name: string;
	parameters: unknown;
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

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.type === "text" ? part.text ?? "" : "").join("\n");
}

function assertFlatObjectSchema(parameters: unknown): void {
	const schema = JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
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
	t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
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

function createIndexHarness(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-run-service-entry-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	const environmentKeys = ["PI_CODING_AGENT_DIR", SUBAGENT_ENV, RUN_SERVICE_ENDPOINT_ENV, RUN_SERVICE_TOKEN_ENV];
	const previous = new Map(environmentKeys.map((key) => [key, process.env[key]]));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env[SUBAGENT_ENV];
	delete process.env[RUN_SERVICE_ENDPOINT_ENV];
	delete process.env[RUN_SERVICE_TOKEN_ENV];

	const handlers = new Map<string, Handler>();
	const tools = new Map<string, RegisteredTool>();
	const notifications: string[] = [];
	let sessionId = "session-one";
	const pi = {
		on: (event: string, handler: Handler) => { handlers.set(event, handler); return () => {}; },
		registerTool: (tool: RegisteredTool) => { tools.set(tool.name, tool); },
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		hasUI: false,
		isProjectTrusted: () => true,
		sessionManager: {
			getBranch: () => [],
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
		},
		modelRegistry: { getAvailable: () => [], getAll: () => [] },
		scopedModels: [],
		ui: { notify: (message: string) => notifications.push(message) },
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
			await invoke("session_shutdown", { type: "session_shutdown", reason: "test-cleanup" });
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		}
	});
	return {
		root,
		cwd,
		ctx,
		notifications,
		invoke,
		tool,
		setSessionId: (value: string) => { sessionId = value; },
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

test("session_shutdown bounds cleanup and clears credentials for every lifecycle reason", { timeout: 30_000 }, async (t) => {
	const harness = createIndexHarness(t);
	const script = writeScript(harness.root, `
const fs = require("node:fs");
${LONG_RUNNING_SERVICE}
`);
	for (const reason of ["quit", "new", "resume", "fork", "reload"] as const) {
		await t.test(reason, async () => {
			await harness.invoke("session_start", { type: "session_start" });
			const endpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
			const token = process.env[RUN_SERVICE_TOKEN_ENV];
			assert.ok(endpoint && token, "session_start did not publish run-service credentials");
			assert.equal(new URL(endpoint).hostname, "127.0.0.1");
			const client = new RunServiceClient({ endpoint, token, timeoutMs: 1000 });
			assert.equal((await client.request({ action: "list" })).action, "list");

			const start = await harness.tool("run_service").execute("start-service", {
				action: "start",
				service: "web",
				command: [process.execPath, script],
				cwd: ".",
			});
			const started = successfulStart(start.details);
			assert.equal(typeof started.pid, "number");

			const shutdownStartedAt = Date.now();
			await harness.invoke("session_shutdown", { type: "session_shutdown", reason });
			assert.ok(Date.now() - shutdownStartedAt < 5000, `${reason} shutdown exceeded its bounded cleanup budget`);
			assert.equal(process.env[RUN_SERVICE_ENDPOINT_ENV], undefined);
			assert.equal(process.env[RUN_SERVICE_TOKEN_ENV], undefined);
			await assert.rejects(client.request({ action: "list" }), (error: unknown) => {
				assert.ok(error instanceof RunServiceClientError);
				assert.equal(error.code, "main_unavailable");
				return true;
			});
			assert.equal(pidAlive(started.pid!), false, `${reason} left the service process running`);
		});
	}
});

test("repeated session_start replaces the old runtime and closes its listening port", { timeout: 15_000 }, async (t) => {
	const harness = createIndexHarness(t);
	const script = writeScript(harness.root, `
const fs = require("node:fs");
${LONG_RUNNING_SERVICE}
`);
	await harness.invoke("session_start", { type: "session_start" });
	const firstEndpoint = process.env[RUN_SERVICE_ENDPOINT_ENV];
	const firstToken = process.env[RUN_SERVICE_TOKEN_ENV];
	assert.ok(firstEndpoint && firstToken);
	const firstClient = new RunServiceClient({ endpoint: firstEndpoint, token: firstToken, timeoutMs: 1000 });
	const firstStart = await harness.tool("run_service").execute("first-start", {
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
	await assert.rejects(firstClient.request({ action: "list" }), (error: unknown) => {
		assert.ok(error instanceof RunServiceClientError);
		assert.equal(error.code, "main_unavailable");
		return true;
	});
	assert.equal(pidAlive(firstService.pid!), false, "replaced runtime left its service process running");
	const secondClient = new RunServiceClient({ endpoint: secondEndpoint, token: secondToken, timeoutMs: 1000 });
	assert.equal((await secondClient.request({ action: "list" })).action, "list");
});

test("main run_service tool formats logs failures with code and message", { timeout: 15_000 }, async (t) => {
	const harness = createIndexHarness(t);
	await harness.invoke("session_start", { type: "session_start" });
	const result = await harness.tool("run_service").execute("missing-logs", {
		action: "logs",
		service: "missing",
	});
	const text = textOf(result);
	assert.match(text, /code: not_found/);
	assert.match(text, /message: No run service named "missing" exists in this session/);
	assert.doesNotMatch(text, /\(no output\)/);
});

function createCompanionHarness(t: TestContext) {
	const root = tempDir(t, "sharp-agents-run-service-companion-");
	const environmentKeys = [SUBAGENT_ENV, RUN_SERVICE_ENDPOINT_ENV, RUN_SERVICE_TOKEN_ENV];
	const previous = new Map(environmentKeys.map((key) => [key, process.env[key]]));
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

test("companion run_service registers a flat object parameter schema", (t) => {
	const harness = createCompanionHarness(t);
	assertFlatObjectSchema(harness.tool.parameters);
});

test("companion reports main_unavailable without spawning when credentials are incomplete", { timeout: 15_000 }, async (t) => {
	for (const scenario of ["neither", "endpoint-only", "token-only"] as const) {
		await t.test(scenario, async (t) => {
			const harness = createCompanionHarness(t);
			if (scenario !== "neither") process.env[RUN_SERVICE_ENDPOINT_ENV] = "http://127.0.0.1:1";
			if (scenario !== "neither") process.env[RUN_SERVICE_TOKEN_ENV] = "token";
			if (scenario === "endpoint-only") delete process.env[RUN_SERVICE_TOKEN_ENV];
			if (scenario === "token-only") delete process.env[RUN_SERVICE_ENDPOINT_ENV];
			const marker = path.join(harness.root, "spawned.marker");
			const result = await harness.tool.execute("companion-start", {
				action: "start",
				service: "web",
				command: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned")`],
				cwd: ".",
			});
			assert.equal(result.isError, true);
			assert.match(textOf(result), /"code":"main_unavailable"/);
			const details = result.details as { error: { code: string } };
			assert.equal(details.error.code, "main_unavailable");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(fs.existsSync(marker), false, "companion spawned a local service process");
		});
	}
});
