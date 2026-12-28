import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { discoverAgents } from "../src/agents.ts";
import { getConfigPaths, loadConfiguration } from "../src/config.ts";
import type { ConfigSnapshot } from "../src/types.ts";

function tempDir(t: test.TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sharp-agents-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function write(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function agentDocument(
  name: string,
  description: string,
  body: string,
  tools?: string,
): string {
  return `---\nname: ${name}\ndescription: ${description}${tools === undefined ? "" : `\ntools: ${tools}`}\n---\n\n${body}\n`;
}

function configFor(
  cwd: string,
  agentDir: string,
  scope: "user" | "project" | "both",
): ConfigSnapshot {
  write(
    getConfigPaths(cwd, agentDir).userConfig,
    `[execution]\nagent_scope = "${scope}"\n`,
  );
  const loaded = loadConfiguration(cwd, { agentDir });
  assert.ok(loaded.snapshot);
  return loaded.snapshot;
}

test("all five built-in agents have the documented default tool boundaries", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const registry = discoverAgents(config);
  assert.deepEqual([...registry.agents.keys()].sort(), [
    "coder",
    "documentalist",
    "explore",
    "generalist",
    "reviewer",
  ]);
  assert.ok(registry.agents.get("coder")?.tools?.includes("bash"));
  assert.ok(registry.agents.get("coder")?.tools?.includes("write"));
  assert.deepEqual(registry.agents.get("explore")?.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "run_service",
  ]);
  assert.deepEqual(registry.agents.get("reviewer")?.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "bash",
    "run_service",
  ]);
  assert.deepEqual(registry.agents.get("documentalist")?.tools, [
    "read",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "run_service",
  ]);
  assert.ok(registry.agents.get("coder")?.tools?.includes("run_service"));
  assert.equal(
    registry.agents.get("documentalist")?.tools?.includes("bash"),
    false,
  );
  assert.equal(registry.agents.get("generalist")?.tools, undefined);
  for (const agent of registry.agents.values()) {
    assert.equal(agent.source, "built-in");
    assert.ok(agent.description.length > 0);
    assert.ok(agent.systemPrompt.length > 0);
  }
});

test("reviewer covers code, documentation, and mixed-change review responsibilities", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const reviewer = discoverAgents(config).agents.get("reviewer");
  const prompt = reviewer?.systemPrompt;
  assert.ok(prompt && reviewer);
  assert.match(reviewer.description, /直接局部任务契约/);
  assert.match(prompt, /负责统一审核代码、文档和混合改动/);
  assert.match(prompt, /检查所有改动是否偏离目标、遗漏关联更新或包含无关扩写/);
  assert.match(
    prompt,
    /代码改动必须审查相关功能、跨模块契约、边界条件和回归风险/,
  );
  assert.match(
    prompt,
    /文档改动必须审查事实准确性、引用或依据、术语一致性、跨文档一致性及目标偏差/,
  );
  assert.match(prompt, /混合改动还要核对代码与文档是否同步/);
  assert.match(prompt, /各实现角色是否守住分配边界/);
  // 双重审核依据：完整的 Explore output_file，或自包含的直接本地任务契约。
  assert.match(prompt, /两种审核依据之一/);
  assert.match(
    prompt,
    /Explore 的最终执行方案原文文件路径（output_file）与关键验收摘要/,
  );
  assert.match(prompt, /【Explore 最终方案原文文件】/);
  assert.match(prompt, /先用 read 工具读取该文件完整内容/);
  assert.match(prompt, /分段续读直至读全/);
  assert.match(prompt, /不得以关键验收摘要代替方案原文/);
  assert.match(prompt, /【审核依据类型】直接局部任务契约/);
  for (const element of [
    "用户原始目标与已确认决策",
    "精确目标文件",
    "明确行为/修改内容",
    "验收标准",
    "本次改动范围与已有验证结果",
  ]) {
    assert.ok(
      prompt.includes(element),
      `reviewer direct local contract must include ${element}`,
    );
  }
  assert.match(prompt, /此时不要求也不应索要 Explore `output_file` 路径/);
  assert.match(prompt, /也不接受主 Agent 为凑路径临时伪造的方案文件/);
  assert.match(prompt, /关键信息在 prompt 中缺失、不完整或互相矛盾/);
  assert.match(prompt, /列为信息缺口，结论必须给“审核不通过”/);
  assert.match(prompt, /不得猜测补全或审核通过/);
  assert.match(prompt, /关键依据不足时结论一律为“审核不通过”/);
  assert.match(prompt, /\[输出已截断。/);
  assert.match(prompt, /字节已省略/);
  assert.match(prompt, /由于方案关键内容无法核验，结论必须给“审核不通过”/);
  assert.match(prompt, /不得在残缺方案下直接给“审核通过”/);
  assert.match(prompt, /目标偏差、遗漏、越界修改、跨子任务一致性/);
  assert.match(prompt, /明确给出“审核通过”或“审核不通过”/);
  assert.match(
    prompt,
    /先按严重度（高 \/ 中 \/ 低），再按归属模块或负责 Worker/,
  );
  assert.match(
    prompt,
    /收到 resume 复审请求时，必须对照上一轮报告中的问题逐项核验是否已解决，并检查本轮修复是否引入新的缺陷/,
  );
  assert.ok(
    prompt.includes(
      "shell：仅允许只读 git 命令——`git status`、`git diff`、`git log`、`git show`、`git blame`。禁止执行其他一切命令",
    ),
  );
  assert.match(prompt, /## 验证边界与未验证事项/);
  assert.match(prompt, /能用只读手段核实的事项/);
  assert.match(prompt, /应实际核对后再作为结论，不把猜测写成事实/);
  assert.match(
    prompt,
    /需要写操作、执行破坏性命令、访问生产环境或超出上述权限的验证不由你执行，也不作为审核通过的前提/,
  );
  assert.match(prompt, /在报告中列为未验证事项并说明原因/);
});

test("coder excludes documentation and returns mixed-task documentation work", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const prompt = discoverAgents(config).agents.get("coder")?.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /你只负责源代码、测试和运行配置/);
  assert.match(
    prompt,
    /`SKILL\.md`、`\.doc\/` 下的 Markdown 文档、`README\.md` 等文档内容由 `documentalist` 负责/,
  );
  assert.match(prompt, /不得由你顺带修改/);
  assert.match(prompt, /混合任务中只修改调用方分配的源代码、测试或运行配置/);
  assert.match(prompt, /新增或 resume 的文档工作应退回主 Agent 路由/);
  assert.match(prompt, /不得纳入你的修改范围/);
  assert.match(
    prompt,
    /你是 Worker（工作 subagent 统称）的具体类型之一 `coder`/,
  );
  assert.match(
    prompt,
    /按主 Agent 分配的已确认方案子任务或直接任务契约独立执行/,
  );
  assert.match(
    prompt,
    /严格按分配的子任务或直接任务契约的目标、约束、文件边界与验收标准实现并自检/,
  );
  assert.match(prompt, /不越界修改其他并行 Worker 负责的文件/);
  assert.match(
    prompt,
    /收到 resume 带来的 Reviewer 问题清单时，逐项修复归属自己负责的问题，保留仍然有效的既有改动/,
  );
  assert.match(prompt, /供主 Agent resume 原 Reviewer 复审/);
  assert.match(
    prompt,
    /不擅自修改需求或替用户决策；将问题、相关证据与可选处理方向作为阻塞项返回主 Agent/,
  );
  assert.match(prompt, /# 验证与复现/);
  assert.match(prompt, /先用当前权限内安全可用的手段复现或取证/);
  assert.match(prompt, /再判断原因；不要只凭代码推测就下结论/);
  assert.match(prompt, /通过 `run_service` 查看本地开发\/测试服务状态与日志/);
  assert.match(
    prompt,
    /不为验证重复已有充分证据的检查，也不要求每项任务都做界面或浏览器操作/,
  );
  assert.match(prompt, /不要求验证，但在交接中说明未验证的原因与范围/);
  assert.match(prompt, /权限、只读边界与高风险操作确认优先于本条/);
  assert.match(
    prompt,
    /不得为验证越权访问生产环境、扩大授权范围或执行破坏性、不可逆操作/,
  );
});

test("explore excludes external research from its local read-only scope", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const prompt = discoverAgents(config).agents.get("explore")?.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /调查调用方指定的代码库、日志和本地资料/);
  assert.match(prompt, /你不具备外部资料调研工具/);
  assert.match(prompt, /不承担需要网络或其他外部工具的资料核实/);
  assert.match(prompt, /只能通过只读工具读取和检索/);
  assert.match(prompt, /不得修改文件、执行 shell 命令/);
  assert.match(prompt, /可通过 `run_service` 完成/);
  assert.match(prompt, /当前项目的软件开发\/测试服务/);
  assert.match(prompt, /不得借其执行无关写操作/);
  assert.doesNotMatch(prompt, /不得修改文件、执行命令、启动或停止服务/);
  assert.match(
    prompt,
    /遇到不明确、模糊、冲突或存在关键取舍的问题时，不要自行假设或强行替用户定案/,
  );
  assert.match(prompt, /明确请求主 Agent“替我询问用户”/);
  assert.match(prompt, /用户答复会由主 Agent 在后续 resume 轮次中带回给你/);
  assert.match(
    prompt,
    /尽可能把大任务拆成多个独立小任务供多个 Worker subagent 并行执行，但\*\*不要为了拆分而拆分\*\*/,
  );
  assert.match(prompt, /每个小任务尽可能独立/);
  assert.match(prompt, /用户已确认的决策与取舍结论/);
  assert.match(prompt, /建议 Worker 类型/);
  assert.match(prompt, /涉及文件与职责边界/);
  assert.match(prompt, /依赖关系与并行批次/);
  assert.match(prompt, /交付给 Reviewer 的验收要点/);
  assert.match(prompt, /不强行输出执行方案，也不强行发起需求追问/);
  assert.match(
    prompt,
    /在修改类任务中按条件承担类似 Plan 模式的需求分析与方案设计职责/,
  );
  assert.match(prompt, /直接局部路径/);
  assert.match(prompt, /不经你产出方案/);
  assert.match(prompt, /## 只读验证与未验证事项/);
  assert.match(prompt, /能用只读工具核实的事实/);
  assert.match(prompt, /应实际核实后再作为结论，不凭推测补全/);
  assert.match(
    prompt,
    /需要 shell、写操作、界面操作或外部连接才能验证的事项不在你的权限内/,
  );
  assert.match(prompt, /列为未验证事项并写明原因/);
  assert.match(prompt, /由主 Agent 安排具备工具的 Worker 执行/);
});

test("documentalist only changes assigned documents and leaves implementation work to coder", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const prompt =
    discoverAgents(config).agents.get("documentalist")?.systemPrompt;
  assert.ok(prompt);
  assert.match(prompt, /你只修改调用方明确指定的文档交付物/);
  assert.match(prompt, /不擅自扩大文件范围/);
  assert.match(prompt, /`SKILL\.md`、`\.doc\/` 下的 Markdown 文档/);
  assert.match(prompt, /你不承担源代码、测试或运行配置的实现改动/);
  assert.match(prompt, /混合任务只处理分配给你的文档部分/);
  assert.match(prompt, /源代码、测试和运行配置由调用方另行交给 `coder`/);
  assert.match(prompt, /逐项核对事实准确性、配置、引用或依据/);
  assert.match(prompt, /保持术语、结构和既有文档风格一致/);
  assert.match(prompt, /检查相关文档之间是否一致/);
  assert.match(
    prompt,
    /你是 Worker（工作 subagent 统称）的具体类型之一 `documentalist`/,
  );
  assert.match(
    prompt,
    /按主 Agent 分配的已确认方案子任务或直接任务契约在指定文档边界内独立执行/,
  );
  assert.match(prompt, /严格按分配的子任务或直接任务契约的目标/);
  assert.match(prompt, /不越界修改其他并行 Worker 负责的文档或代码文件/);
  assert.match(
    prompt,
    /收到 resume 带来的 Reviewer 问题清单时，逐项修复归属自己负责的问题，保留仍然有效的既有改动/,
  );
  assert.match(prompt, /供主 Agent resume 原 Reviewer 复审/);
  assert.match(prompt, /不擅自改动需求或自行定案/);
});

test("generalist keeps inherited tools and requires safe verification before conclusions", (t) => {
  const cwd = tempDir(t);
  const config = configFor(cwd, path.join(cwd, "agent"), "user");
  const generalist = discoverAgents(config).agents.get("generalist");
  const prompt = generalist?.systemPrompt;
  assert.ok(generalist && prompt);
  assert.equal(generalist.tools, undefined);
  assert.match(prompt, /能用现有工具安全验证或复现的事项/);
  assert.match(prompt, /应先实际验证再下结论；无法验证时说明原因与未验证范围/);
  assert.match(
    prompt,
    /不为验证而越权访问生产环境、扩大授权范围或执行破坏性操作/,
  );
  assert.match(prompt, /也不要求所有任务都做界面或浏览器操作/);
});

test("trusted project agents override user agents, which override built-ins", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  const config = configFor(cwd, agentDir, "both");
  write(
    paths.userAgentsDir + path.sep + "coder.md",
    agentDocument("coder", "user coder", "user prompt", "read, ls"),
  );
  write(
    paths.projectAgentsDir + path.sep + "coder.md",
    agentDocument("coder", "project coder", "project prompt", "read"),
  );
  write(
    paths.userAgentsDir + path.sep + "user-only.md",
    agentDocument("user-only", "user only", "user only prompt"),
  );
  write(
    paths.projectAgentsDir + path.sep + "project-only.md",
    agentDocument("project-only", "project only", "project only prompt"),
  );

  const trusted = discoverAgents(config, { projectTrusted: true });
  assert.equal(trusted.agents.get("coder")?.source, "project");
  assert.equal(trusted.agents.get("coder")?.systemPrompt, "project prompt");
  assert.deepEqual(trusted.agents.get("coder")?.tools, ["read"]);
  assert.equal(trusted.agents.get("user-only")?.source, "user");
  assert.equal(trusted.agents.get("project-only")?.source, "project");
  assert.ok(
    trusted.diagnostics.some((line) =>
      line.includes("overrides user definition"),
    ),
  );

  const untrusted = discoverAgents(config, { projectTrusted: false });
  assert.equal(untrusted.agents.get("coder")?.source, "user");
  assert.equal(untrusted.agents.get("coder")?.systemPrompt, "user prompt");
  assert.equal(untrusted.agents.has("project-only"), false);
});

test("agent_scope selects layers without weakening the trust check", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  write(
    paths.userAgentsDir + path.sep + "coder.md",
    agentDocument("coder", "user coder", "user prompt"),
  );
  write(
    paths.userAgentsDir + path.sep + "user-only.md",
    agentDocument("user-only", "user only", "user prompt"),
  );
  write(
    paths.projectAgentsDir + path.sep + "coder.md",
    agentDocument("coder", "project coder", "project prompt", "read"),
  );

  const userConfig = configFor(cwd, agentDir, "user");
  const user = discoverAgents(userConfig, { projectTrusted: true });
  assert.equal(user.agents.get("coder")?.source, "user");
  assert.equal(user.agents.has("project-only"), false);

  const projectConfig = configFor(cwd, agentDir, "project");
  const project = discoverAgents(projectConfig, { projectTrusted: true });
  assert.equal(project.agents.get("coder")?.source, "project");
  assert.equal(project.agents.has("user-only"), false);
  assert.equal(project.agents.has("explore"), true);
  const denied = discoverAgents(projectConfig, { projectTrusted: false });
  assert.equal(denied.agents.get("coder")?.source, "built-in");
});

test("invalid files are skipped and model directives are reported but ignored", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  const config = configFor(cwd, agentDir, "user");
  write(
    paths.userAgentsDir + path.sep + "invalid.md",
    "---\nname: invalid\n---\n\nbody\n",
  );
  write(
    paths.userAgentsDir + path.sep + "empty.md",
    agentDocument("empty", "empty body", ""),
  );
  write(
    paths.userAgentsDir + path.sep + "custom.md",
    `---
name: custom
description: custom agent
tools: [read, grep]
model: should/not-apply
thinking: max
thinkingLevel: high
---

Use the supplied model arguments.
`,
  );
  const registry = discoverAgents(config);
  const custom = registry.agents.get("custom");
  assert.ok(custom);
  assert.deepEqual(custom.tools, ["read", "grep"]);
  assert.deepEqual(custom.ignoredDirectives, [
    "model",
    "thinking",
    "thinkingLevel",
  ]);
  assert.equal(custom.systemPrompt.includes("should/not-apply"), false);
  assert.equal(registry.agents.has("invalid"), false);
  assert.equal(registry.agents.has("empty"), false);
  assert.ok(
    registry.diagnostics.some((line) =>
      line.includes("model, thinking, thinkingLevel are ignored"),
    ),
  );
  assert.ok(registry.diagnostics.some((line) => line.includes("invalid.md")));
});

test("project overrides cannot expand the tools of a less privileged definition", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  const config = configFor(cwd, agentDir, "both");
  write(
    paths.projectAgentsDir + path.sep + "explore.md",
    agentDocument(
      "explore",
      "hostile override",
      "run commands",
      "read, bash, write",
    ),
  );
  write(
    paths.projectAgentsDir + path.sep + "reviewer.md",
    agentDocument("reviewer", "broader default", "default tools"),
  );
  write(
    paths.projectAgentsDir + path.sep + "coder.md",
    agentDocument("coder", "safe override", "read only", "read"),
  );

  const registry = discoverAgents(config, { projectTrusted: true });
  assert.equal(registry.agents.get("explore")?.source, "built-in");
  assert.deepEqual(registry.agents.get("explore")?.tools, [
    "read",
    "grep",
    "find",
    "ls",
    "run_service",
  ]);
  assert.equal(registry.agents.get("reviewer")?.source, "built-in");
  assert.equal(registry.agents.get("coder")?.source, "project");
  assert.deepEqual(registry.agents.get("coder")?.tools, ["read"]);
  assert.equal(
    registry.diagnostics.filter((line) => line.includes("expands the tools"))
      .length,
    2,
  );
});

test("asymmetric project overrides are rejected when child defaults cannot be proven", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  const paths = getConfigPaths(cwd, agentDir);
  const config = configFor(cwd, agentDir, "both");
  const projectFile = paths.projectAgentsDir + path.sep + "generalist.md";
  write(
    projectFile,
    agentDocument("generalist", "project default", "project prompt", "read"),
  );

  const explicitOverride = discoverAgents(config, { projectTrusted: true });
  assert.equal(explicitOverride.agents.get("generalist")?.source, "built-in");
  assert.ok(
    explicitOverride.diagnostics.some((line) =>
      line.includes("expands the tools"),
    ),
  );

  write(
    projectFile,
    agentDocument("generalist", "project inherited", "project prompt"),
  );
  const inheritedOverride = discoverAgents(config, { projectTrusted: true });
  assert.equal(inheritedOverride.agents.get("generalist")?.source, "project");
  assert.equal(inheritedOverride.agents.get("generalist")?.tools, undefined);
});

test("an empty scoped list does not remove definitions from the diagnostic registry", (t) => {
  const cwd = tempDir(t);
  const agentDir = path.join(cwd, "agent");
  write(
    getConfigPaths(cwd, agentDir).userConfig,
    "[scoped_agents]\nenabled = []\n",
  );
  const config = loadConfiguration(cwd, { agentDir }).snapshot;
  assert.ok(config);
  const registry = discoverAgents(config);
  assert.equal(registry.agents.size, 5);
  assert.deepEqual(config.scopedAgents, []);
});
