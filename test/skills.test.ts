import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";

test("sharp-review-standard keeps its directory, name, and code/document/mixed review scope", () => {
	const skill = fs.readFileSync(new URL("../skills/sharp-review-standard/SKILL.md", import.meta.url), "utf8");
	assert.match(skill, /^name: sharp-review-standard$/m);
	assert.match(skill, /本标准用于事后检查一组代码、文档或混合改动/);
	assert.match(skill, /代码或运行配置的实现方式/);
	assert.match(skill, /文档准确性与一致性/);
	assert.match(skill, /混合改动还要检查代码与文档是否同步/);
});
