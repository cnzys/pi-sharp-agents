import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { newAgentId, SessionStore } from "../src/session-store.ts";
import type { AgentDefinition } from "../src/types.ts";

const temporaryDirectories: string[] = [];
function temporaryDirectory(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sharp-agents-store-"));
	temporaryDirectories.push(directory);
	return directory;
}
afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const definition: AgentDefinition = {
	name: "coder",
	description: "test coder",
	tools: ["read", "bash"],
	systemPrompt: "immutable prompt",
	source: "user",
	filePath: "/agents/coder.md",
	ignoredDirectives: [],
};

test("agent IDs satisfy Pi session ID constraints and differ", () => {
	const first = newAgentId(1_700_000_000_000);
	const second = newAgentId(1_700_000_000_000);
	assert.match(first, /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
	assert.notEqual(first, second);
});

test("create, reload and clone preserve the immutable agent snapshot", () => {
	const store = new SessionStore(temporaryDirectory());
	const record = store.createRecord({
		parentSessionId: "parent-one",
		aid: "implement",
		definition,
		model: "provider/model",
		thinking: "low",
		contextWindow: 128000,
		cwd: process.cwd(),
		projectTrusted: false,
	});
	assert.equal(record.runCount, 0);
	assert.equal(fs.readFileSync(record.snapshotPath, "utf8"), "immutable prompt");
	const loaded = store.loadRecord(record.recordPath);
	assert.deepEqual(loaded.agentSnapshot.tools, ["read", "bash"]);
	assert.equal(loaded.contextWindow, 128000);

	const clone = store.cloneForParent(loaded, "parent-two", "/parent/two.jsonl");
	assert.notEqual(clone.id, loaded.id);
	assert.equal(clone.sourceAgentId, loaded.id);
	assert.equal(clone.ownerParentSessionId, "parent-two");
	assert.equal(clone.snapshotPath.includes(loaded.id), false);
	assert.equal(fs.readFileSync(clone.snapshotPath, "utf8"), "immutable prompt");
	assert.notEqual(clone.recordPath, loaded.recordPath);
	assert.equal(fs.existsSync(loaded.recordPath), true);
});

test("record loading rejects paths outside the private storage root", () => {
	const root = temporaryDirectory();
	const store = new SessionStore(root);
	const outside = path.join(temporaryDirectory(), "record.json");
	fs.writeFileSync(outside, "{}");
	assert.throws(() => store.loadRecord(outside), /outside/);
});
