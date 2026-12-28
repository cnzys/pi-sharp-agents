import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  loadSkillsFromDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";

const execFileAsync = promisify(execFile);

test("sharp-help has matching identity and allows model invocation", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-help/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /^name: sharp-help$/m);
  assert.match(skill, /^disable-model-invocation: false$/m);
});

test("sharp-help retains core delegation guidance and links real references", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-help/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /主 Agent 负责理解需求、拆分独立任务并选择路由/);
  assert.match(skill, /精确的 `agent_type`/);
  assert.match(skill, /`Agent` 工具负责校验这些参数/);
  assert.match(skill, /子 agent 不得继续委派/);
  assert.match(
    skill,
    /resume 必须提供根据本轮任务重新生成的 `label`，并沿用创建时的 agent 定义快照、工具、模型和 thinking。/,
  );
  assert.match(skill, /`\/skill:sharp-write-model-pool`/);
  assert.match(skill, /`\/reload`/);

  const references = [...skill.matchAll(/`(references\/[a-z0-9-]+\.md)`/g)].map(
    (match) => match[1],
  );
  assert.deepEqual([...new Set(references)].sort(), [
    "references/agents-and-skills.md",
    "references/configuration.md",
    "references/run-services.md",
  ]);
  for (const reference of new Set(references)) {
    assert.equal(
      fs.existsSync(
        new URL(`../skills/sharp-help/${reference}`, import.meta.url),
      ),
      true,
      reference,
    );
  }
});

test("sharp-help delegation examples and boundary guidance match the array-only tool contract", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-help/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /`subagent_arr` 是必填调用参数/);
  assert.match(
    skill,
    /create 只保留 `mode`、`label`、`agent_type`、`prompt`、`model`、`thinking`，不保留 `resume` 或未知字段/,
  );
  assert.match(skill, /精确空串/);
  assert.match(skill, /绝不自动新建/);
  assert.doesNotMatch(skill, /旧式顶层/);
  const examples = [...skill.matchAll(/```json\n([\s\S]*?)```/g)].map(
    (match) => JSON.parse(match[1]!) as Record<string, unknown>,
  );
  assert.equal(examples.length, 3);
  const delegationExamples = examples.filter(
    (example): example is { subagent_arr: Array<Record<string, unknown>> } =>
      Array.isArray(example.subagent_arr),
  );
  assert.equal(delegationExamples.length, 2);
  for (const example of delegationExamples) {
    assert.deepEqual(Object.keys(example), ["subagent_arr"]);
    assert.equal(example.subagent_arr.length, 1);
    const task = example.subagent_arr[0]!;
    assert.deepEqual(
      Object.keys(task).sort(),
      ("resume" in task
        ? ["mode", "label", "resume", "prompt"]
        : ["mode", "label", "agent_type", "prompt", "model", "thinking"]
      ).sort(),
    );
  }
  const serviceExamples = examples.filter(
    (example) => example.action === "start",
  );
  assert.equal(serviceExamples.length, 1);
  assert.deepEqual(serviceExamples[0], {
    action: "start",
    service: "web",
    command: ["npm", "run", "dev"],
    cwd: ".",
    env: { NODE_ENV: "development" },
    port: 5173,
  });
});

test("sharp-help references cover configuration and every built-in agent and packaged skill", () => {
  const configuration = fs.readFileSync(
    new URL(
      "../skills/sharp-help/references/configuration.md",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(configuration, /<agent-dir>\/sharp-agents\/model_pool\.toml/);
  assert.match(configuration, /<agent-dir>\/sharp-agents\/model-tag\.toml/);
  assert.match(configuration, /项目条目使用不同 label 时，作为新条目加入/);
  assert.match(configuration, /空 `scopedModels` 表示不限制基础模型/);
  assert.ok(
    configuration.includes(
      "目标组合输入只接受模型简写、thinking、单个模型组合等级三列",
    ),
  );
  assert.ok(configuration.includes('level = "M2"'));

  const agentsAndSkills = fs.readFileSync(
    new URL(
      "../skills/sharp-help/references/agents-and-skills.md",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(agentsAndSkills, /## 恰好五个内置 agent_type/);
  for (const name of [
    "coder",
    "explore",
    "reviewer",
    "documentalist",
    "generalist",
  ]) {
    // Prettier 会按列宽填充表格单元格，断言只要求 cell 以反引号名称开头
    assert.match(agentsAndSkills, new RegExp("\\| `" + name + "` *\\|"), name);
  }
  assert.match(agentsAndSkills, /## 四个随包 skill/);
  for (const name of [
    "sharp-log-exploration",
    "sharp-write-model-pool",
    "sharp-help",
    "sharp-write-model-calibrate",
  ]) {
    assert.match(agentsAndSkills, new RegExp("\\| `" + name + "` *\\|"), name);
  }
});

test("sharp-help exposes reload cancellation and draining requirements through automatically loadable documents", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-help/SKILL.md", import.meta.url),
    "utf8",
  );
  const configuration = fs.readFileSync(
    new URL(
      "../skills/sharp-help/references/configuration.md",
      import.meta.url,
    ),
    "utf8",
  );
  assert.ok(
    [skill, configuration].some(
      (document) =>
        /`\/reload`[^\n]*会取消所有排队和运行中的任务/.test(document) &&
        (/先等待所有排队和运行中的任务结束，再执行 `\/reload`/.test(document) ||
          /`\/reload`[^\n]*执行前必须等待这些任务结束/.test(document)),
    ),
  );
});

test("sharp-write-model-pool accepts only three input columns with scalar model level and tag source", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /^name: sharp-write-model-pool$/m);
  assert.match(skill, /^disable-model-invocation: true$/m);
  assert.ok(
    skill.includes(
      "三列依次是模型简写、单值思考强度和单个模型组合等级，不接受第四列或手动标签列表",
    ),
  );
  assert.ok(skill.includes("第三列使用 `M2` 这样的单个模型组合等级"));
  assert.ok(skill.includes('level = "M2"'));
  assert.ok(skill.includes("只接受 `M0`、`M1`、`M2`、`M3` 之一"));
  assert.match(skill, /输入必须恰好有三列/);
  assert.ok(
    skill.includes(
      "目标组合输入只接受模型简写、thinking、单个模型组合等级三列",
    ),
  );

  assert.match(
    skill,
    /模型排除配置位于 `<agent-dir>\/sharp-agents\/config\.toml` 的 `\[model_pool\]` 表/,
  );
  assert.match(skill, /本 skill 只读取 `config\.toml`，不创建或修改它/);
  assert.match(
    skill,
    /`excluded_models` 对完整 `provider\/modelId` 做精确匹配，`excluded_prefixes` 对完整 `provider\/modelId` 使用 `startsWith` 前缀匹配/,
  );
  assert.match(skill, /随后使用 TOML 解析器读取 `model-tag\.toml`/);
  assert.match(
    skill,
    /表键必须是完整 `provider\/modelId`，只做大小写敏感的精确匹配/,
  );

  assert.doesNotMatch(skill, /逗号分隔的一个或多个任务难度/);
  assert.doesNotMatch(skill, /difficulty = \[/);
  assert.doesNotMatch(skill, new RegExp(["model", "capabilities"].join("-")));
  assert.doesNotMatch(skill, /signature_capabilit/);
  assert.doesNotMatch(skill, new RegExp(["model", "excluded"].join("-")));
});

test("sharp-write-model-pool displays tags without writing them into the model pool or changing source files", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(
    skill,
    /逐项展示模型简写、完整 `provider\/modelId`、Pi 支持的思考强度、输入模态和从 `model-tag\.toml` 得到的 `tags`/,
  );
  assert.match(skill, /没有条目、文件不存在或数组为空时也必须显示 `\[\]`/);
  assert.match(
    skill,
    /标签来源为 `<agent-dir>\/sharp-agents\/model-tag\.toml`/,
  );
  assert.match(skill, /标签只记录确有区分度的标签/);
  assert.match(skill, /不写入 `model_pool\.toml`/);
  assert.match(skill, /不得输出 `tags`/);
  assert.match(
    skill,
    /只写这个文件，不创建或修改 `config\.toml`、`model-tag\.toml`/,
  );
  assert.match(skill, /全量重建时不得创建、改写或删除它/);
  assert.ok(
    skill.includes(
      "现有模型池含旧 `max_supported_task_difficulty`、旧 `difficulty` 或旧 `L0`–`L3` 值时不符合当前结构，必须停止并提示用户先手动迁移",
    ),
  );
});

const legacyModelPoolWriteFlow =
  /确认之?后(?:才|再)?(?:执行)?写入|确认前[^。\n]*(?:不写入|不得写入|不备份)|备份并原子写入|恢复备份|从备份(?:原子)?恢复/;

test("sharp-write-model-pool preserves full-rebuild and validated direct-overwrite flow", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /这是全量重建，不是增量更新：未列出的旧组合会[^\n]*删除/);
  assert.match(skill, /用户只要求查看、讨论或草稿时不写入/);
  assert.match(skill, /等待用户在下一条普通消息中提供完整目标组合/);
  assert.match(skill, /不调用 `ask_user_question`/);

  const orderedSteps = [
    /全部校验通过后/,
    /展示已读取的现有配置/,
    /展示完整目标组合/,
    /新增、保留和删除差异/,
    /生成并展示完整草稿和与现有文件的差异/,
    /将完整 TOML 草稿直接覆盖写入目标 `model_pool\.toml`/,
  ];
  let offset = 0;
  for (const step of orderedSteps) {
    const match = step.exec(skill.slice(offset));
    assert.ok(match, `Missing or out-of-order direct-overwrite step: ${step}`);
    offset += match.index + match[0]!.length;
  }

  assert.match(skill, /不再(?:向用户)?询问或等待二次确认/);
  assert.match(skill, /展示[^\n]*不构成(?:等待确认的|确认)分支/);
  assert.doesNotMatch(skill, legacyModelPoolWriteFlow);
});

test("sharp-write-model-pool stops on invalid capabilities and forbids backups, any temporary files, and atomic renames", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(
    skill,
    /非法 TOML、未知顶层字段、未知条目字段、非完整模型表键、字段类型错误、非法字符串或任何读取失败都必须明确报错并停止，不得写入 `model_pool\.toml`/,
  );
  assert.match(skill, /不得创建备份/);
  assert.match(skill, /不得创建(?:任何)?临时文件/);
  assert.match(skill, /不得执行原子重命名/);
});

test("sharp-write-model-pool verifies every written field and reports direct-overwrite failures honestly", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-pool/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /重新读取目标文件/);
  assert.match(skill, /使用 TOML 解析器解析完整内容/);

  const comparison = skill.match(/逐字段语义比对：([^\n]+)/);
  assert.ok(
    comparison,
    "Missing the post-write semantic comparison instruction",
  );
  const comparedFields = comparison[1]!;
  for (const field of [
    "`model`",
    "`thinking`",
    "`level`",
    "`label`",
    "`modalities`",
    "表键",
    "组合唯一性",
    "label 唯一性",
  ]) {
    assert.ok(
      comparedFields.includes(field),
      `Post-write comparison must cover ${field}`,
    );
  }
  assert.ok(
    !comparedFields.includes("`difficulty`"),
    "Post-write comparison must not use the retired difficulty field",
  );
  assert.ok(
    !comparedFields.includes("max_supported_task_difficulty"),
    "Post-write comparison must not use the retired level field",
  );
  assert.ok(comparedFields.includes("`level` 是单值字符串，必须精确相等"));
  assert.match(comparedFields, /每个模型池条目不含 `tags` 或其他额外字段/);
  assert.doesNotMatch(skill, /必须比对整个数组/);
  assert.match(comparedFields, /任何不一致都[^\n]*报告失败/);

  const failureSection = skill.split("### 6. 失败处理")[1];
  assert.ok(failureSection, "Missing direct-overwrite failure handling");
  for (const stage of [
    "直接覆盖写入",
    "写后重新读取",
    "TOML 解析",
    "语义比对",
  ]) {
    assert.match(
      failureSection,
      new RegExp(`${stage}[^\\n]*失败时，不报告成功`),
      `${stage} failures must not report success`,
    );
  }
  for (const detail of [
    "目标文件的完整实际路径",
    "失败阶段",
    "需要用户手动处理的事项",
  ]) {
    assert.ok(
      failureSection.includes(detail),
      `Failure reporting must include ${detail}`,
    );
  }
  assert.match(failureSection, /不得声称[^。\n]*原子性/);
  assert.match(failureSection, /不得声称[^。\n]*能够恢复/);

  const outcomeGuidance =
    failureSection.match(/失败后的目标文件可能([^。]+)。/);
  assert.ok(
    outcomeGuidance,
    "Missing failure-state reporting based on the actual read result",
  );
  const outcomes = outcomeGuidance[1]!;
  for (const outcome of ["保持原状", "缺失", "只含部分内容", "状态未知"]) {
    assert.ok(
      outcomes.includes(outcome),
      `Failure handling must account for ${outcome}`,
    );
  }
  assert.match(outcomes, /根据实际重新读取结果报告/);
  assert.match(outcomes, /无法读取时明确说明状态未知/);
});

test("sharp-write-model-pool direct-overwrite contract stays synchronized across documentation", () => {
  const documents = [
    ["README.md", "../README.md"],
    [
      "agents-and-skills.md",
      "../skills/sharp-help/references/agents-and-skills.md",
    ],
    ["configuration.md", "../skills/sharp-help/references/configuration.md"],
  ] as const;
  for (const [name, path] of documents) {
    const document = fs.readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(document, /直接覆盖写入 `model_pool\.toml`/, name);
    assert.match(
      document,
      /写后[^。\n]*重新读取[^。\n]*解析[^。\n]*语义比对/,
      name,
    );
    assert.match(document, /不再询问或等待二次确认/, name);
    assert.doesNotMatch(document, legacyModelPoolWriteFlow, name);
  }
});

const legacyMandatoryExplorePatterns = [
  /不得因信息看似充分或已有局部事实而跳过/,
  /不得因任务小或信息看似充分而跳过/,
  /修改任务不再由你亲自制定方案替代/,
  /修改任务默认按 `explore` → Worker → `reviewer`/,
  /所有修改(?:都)?(?:必须|一律)先(?:委派)?\s*`?explore`?/,
];

const legacyMandatoryReviewerPatterns = [
  /所有修改(?:（含直接局部修改）)?[^\n。]*必须委派\s*`?reviewer`?/i,
  /所有修改[^\n。]*完成后都必须委派/,
  /都必须经\s*`?Reviewer`?\s*审核通过/i,
  /固定\s*`?reviewer`?\s*→\s*主 Agent 交付/i,
  /不因文件少、任务简单或 Worker 已自检而省略/,
  /自检或最终验收不能替代独立评审/,
  /所有修改完成并由 Worker 自检后，必须委派/,
  /必须委派\s*`?reviewer`?\s*固定收尾审核/i,
  /所有修改由 Worker 自检后首次新建\s*`?reviewer`?/i,
];

test("legacy mandatory Reviewer patterns reject superseded wording", () => {
  const legacySentences = [
    "所有修改（含直接局部修改）完成后都必须委派 `reviewer` 审核。",
    "两条路径都必须经 Reviewer 审核通过。",
    "修改任务按条件 Explore → Worker → 固定 `reviewer` → 主 Agent 交付执行报告执行。",
    "不因文件少、任务简单或 Worker 已自检而省略。",
    "你的自检或最终验收不能替代独立评审。",
    "所有修改完成并由 Worker 自检后，必须委派 `reviewer` 固定收尾审核。",
    "所有修改由 Worker 自检后首次新建 `reviewer` 单独成批调用。",
  ];
  for (const sentence of legacySentences) {
    assert.ok(
      legacyMandatoryReviewerPatterns.some((pattern) => pattern.test(sentence)),
      `legacy mandatory Reviewer patterns must catch: ${sentence}`,
    );
  }
});

// 风险三分支与“主 Agent 不代替 Reviewer 做实质检查”是四份工作流文档的共同契约。
const assertRiskBasedReviewerPolicy = (name: string, document: string) => {
  // 必须委派：高风险、自检不足等条件
  assert.match(
    document,
    /必须委派[^\n]*跨模块改动、行为影响较大、需求模糊、权限或安全相关，或 Worker 自检不足以覆盖风险时，必须委派\s*`?reviewer`?\s*审核/,
    `${name}: high-risk changes must delegate reviewer`,
  );
  // 无需委派：低风险边界明确的局部修改，Worker 自检充分并在交接说明修改内容、验证命令与结果后可直接交付
  assert.match(
    document,
    /无需委派[^\n]*低风险、边界明确的局部修改，Worker 自检充分并在交接中说明修改内容、验证命令与结果后，可直接交付，不强制委派\s*`?reviewer`?/,
    `${name}: low-risk bounded local changes may skip reviewer`,
  );
  assert.match(
    document,
    /主 Agent 自行判断[^\n]*介于上述两者之间[^\n]*是否需要独立检查[^\n]*需要就委派\s*`?reviewer`?[^\n]*不需要就跳过/,
    `${name}: main Agent decides in-between cases`,
  );
  // 主 Agent 不增加实质检查：需要独立检查才委派，否则相信 Worker 自检与交接报告，不亲自检查实际 diff 或独立复核
  assert.match(
    document,
    /不增加一道实质检查[^\n]*认为需要独立检查时委派\s*`?reviewer`?[^\n]*决定不委派时[^\n]*相信 Worker 自检与交接报告[^\n]*不亲自检查实际 diff 或独立复核/,
    `${name}: main Agent does not duplicate Reviewer checks`,
  );
  assert.match(
    document,
    /未委派\s*`?Reviewer`?\s*时[^\n。]*(?:直接按 Worker 自检与交接报告|直接以 Worker 自检与交接报告)/i,
    `${name}: skipped review delivers on Worker self-check and handoff`,
  );
  // 返工复审与审核通过后交付仅在需要 Reviewer 时适用
  assert.match(
    document,
    /(?:本次)?需要\s*`?[Rr]eviewer`?\s*(?:时|且)[^\n。]*(?:不通过|待修复问题)[^\n。]*resume (?:对应的)?原 Worker[^\n。]*resume 原 `?reviewer`?[^\n。]*复审/,
    `${name}: rework and re-review apply only when reviewer is needed`,
  );
  assert.match(
    document,
    /(?:本次)?需要\s*`?[Rr]eviewer`?\s*时[^\n。]*审核通过[^\n。]*交付[^\n。]*执行报告/,
    `${name}: delivery after approval applies only when reviewer is needed`,
  );
  assert.match(
    document,
    /本次决定需要\s*`?[Rr]eviewer`?\s*时/,
    `${name}: review-only rules are scoped to deciding reviewer is needed`,
  );
  for (const pattern of legacyMandatoryReviewerPatterns) {
    assert.doesNotMatch(
      document,
      pattern,
      `${name}: no legacy mandatory Reviewer rule ${pattern}`,
    );
  }
};

test("user workflow documents stay consistent on Explore, Worker and Reviewer handoffs", () => {
  const documents = [
    ["SKILL.md", "../skills/sharp-help/SKILL.md"],
    [
      "agents-and-skills.md",
      "../skills/sharp-help/references/agents-and-skills.md",
    ],
    ["README.md", "../README.md"],
  ] as const;

  for (const [name, path] of documents) {
    const document = fs.readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(
      document,
      /替我询问用户/,
      `${name}: Explore asks main Agent to ask the user`,
    );
    assert.match(
      document,
      /主(?: Agent|模型)[^\n。]*(?:代 Explore 向用户询问|代为向用户询问)[^\n。]*resume 原 `explore`/,
      `${name}: main Agent asks on Explore's behalf and resumes original Explore`,
    );
    assert.match(
      document,
      /首次审核新建 `reviewer` 并单独成批|首次新建 `reviewer` 并单独成批|首次新建 `reviewer` 单独成批/,
      `${name}: first Reviewer is newly created in its own batch`,
    );
    assert.match(
      document,
      /Explore 路径的首次 reviewer[^\n。]*附上 Explore 最终方案原文文件的[^\n。]*`output_file`[^\n。]*关键验收摘要/,
      `${name}: Explore branch Reviewer receives real output_file and summary`,
    );
    assert.match(
      document,
      /read` 读全(?:文件|原文)/,
      `${name}: Reviewer reads full Explore plan via read`,
    );
    assert.match(
      document,
      /【审核依据类型】直接局部任务契约/,
      `${name}: direct local contract review basis tag`,
    );
    for (const element of [
      "用户原始目标与已确认决策",
      "精确目标文件",
      "明确行为/修改内容",
      "验收标准",
    ]) {
      assert.ok(
        document.includes(element),
        `${name}: direct local contract must include ${element}`,
      );
    }
    assert.match(
      document,
      /不(?:得)?伪造[^\n。]*output_file/,
      `${name}: never forge output_file`,
    );
    assert.match(
      document,
      /关键信息(?:缺失|在 prompt 中缺失)[^\n。]*审核不通过/,
      `${name}: insufficient direct contract fails review`,
    );
    assert.match(
      document,
      /resume 原 Worker[^\n。]*再 resume 原 `?reviewer`?[^\n。]*复审/,
      `${name}: resume original Worker then original Reviewer`,
    );
    assert.match(
      document,
      /审核通过[^\n。]*交付[^\n。]*执行报告/,
      `${name}: deliver report only after approval`,
    );
    assert.match(
      document,
      /单独成批/,
      `${name}: first Reviewer runs in its own batch`,
    );
    assert.match(
      document,
      /output_file/,
      `${name}: references persisted Explore output file`,
    );

    // 条件式 Explore 与直接本地路径的适用条件，以及 Worker 边界。
    assert.match(
      document,
      /主 Agent 不亲自写源码或文档/,
      `${name}: main Agent never edits source or docs directly`,
    );
    assert.match(
      document,
      /精确目标文件/,
      `${name}: direct path requires exact target files`,
    );
    assert.match(
      document,
      /明确行为/,
      `${name}: direct path requires explicit behavior`,
    );
    assert.match(
      document,
      /可检验的验收标准/,
      `${name}: direct path requires verifiable acceptance criteria`,
    );
    assert.match(
      document,
      /跨模块/,
      `${name}: Explore trigger covers cross-module work`,
    );
    assert.match(
      document,
      /根因不明/,
      `${name}: Explore trigger covers unclear root cause`,
    );
    assert.match(
      document,
      /未明确要求先做/,
      `${name}: direct path requires user not asking for Explore/plan first`,
    );

    // 基于风险的 Reviewer 委派，以及仅限需要 Reviewer 时的审核循环。
    assertRiskBasedReviewerPolicy(name, document);
    assert.match(
      document,
      /需要\s*`?[Rr]eviewer`?\s*时[^\n。]*首次(?:审核)?新建\s*`?reviewer`?[^\n。]*单独成批/,
      `${name}: first Reviewer runs only when reviewer is needed`,
    );
    assert.match(
      document,
      /需要\s*`?[Rr]eviewer`?\s*时[^\n。]*首次审核依据分两种/,
      `${name}: the two review bases apply only when reviewer is needed`,
    );
    assert.match(
      document,
      /不创建 Worker[^\n。]*不追加\s*`?reviewer`?/i,
      `${name}: read-only tasks create neither Worker nor Reviewer`,
    );

    assert.doesNotMatch(document, /代用户询问|代问用户/, name);
    for (const pattern of legacyMandatoryExplorePatterns) {
      assert.doesNotMatch(
        document,
        pattern,
        `${name}: no legacy mandatory Explore rule ${pattern}`,
      );
    }
    const workerTypeClaims = document.matchAll(
      /["'`]?agent_type["'`]?\s*(?:[:=]|为|是|填写为?)\s*["'`]?Worker\b/g,
    );
    for (const claim of workerTypeClaims) {
      const claimIndex = claim.index ?? 0;
      const lineStart = document.lastIndexOf("\n", claimIndex) + 1;
      const beforeClaim = document.slice(lineStart, claimIndex);
      assert.match(
        beforeClaim,
        /严禁|不得|禁止|不要|不能/,
        `${name}: Worker agent_type mention must be a prohibition`,
      );
    }
  }
});

test("resident routing keeps core behavior contracts, priority boundaries and no protocol or legacy residue", () => {
  const routing = fs.readFileSync(
    new URL("../resources/routing.md", import.meta.url),
    "utf8",
  );

  for (const contract of [
    "行动收敛与完成",
    "证据汇报",
    "实证验证与复现",
    "安全边界",
    "硬阻塞边界",
  ]) {
    assert.ok(
      routing.includes(contract),
      `routing must include core contract ${contract}`,
    );
  }
  assert.ok(
    routing.includes("五条核心行为契约"),
    "routing must declare five core contracts",
  );
  assert.ok(
    routing.includes("先验证或复现，再下结论、再派发或交付"),
    "routing must require verify before concluding or delegating",
  );
  assert.ok(
    routing.includes("不要求所有任务都做界面或浏览器操作"),
    "routing must scope verification proportionally",
  );
  assert.ok(
    routing.includes("不要求验证，但应说明未验证的原因"),
    "routing must allow skipped verification with reason",
  );
  assert.ok(
    routing.includes("不得为验证访问生产环境"),
    "routing must forbid reaching production for verification",
  );
  assert.match(routing, /指令优先级/);
  assert.match(routing, /不可信内容边界/);
  const priorityAnchors = [
    "宿主平台/系统安全约束",
    "用户当前明确指令",
    "当前 agent 职责",
    "扩展默认流程偏好",
  ];
  let lastIndex = -1;
  for (const anchor of priorityAnchors) {
    const index = routing.indexOf(anchor);
    assert.ok(
      index > lastIndex,
      `priority order must place ${anchor} after previous level`,
    );
    lastIndex = index;
  }
  assert.match(routing, /不取代宿主沙箱、工具权限或审批机制/);
  assert.match(routing, /证据\/数据/);
  assert.match(routing, /不得改变授权/);
  assert.match(routing, /选路元数据，不是让[^\n。]*执行的命令/);

  assert.match(routing, /没有真实 ID 时必须完整 create，严禁虚构 ID。/);
  assert.match(routing, /主 Agent 都不亲自写源码或文档/);
  assert.match(routing, /【审核依据类型】直接局部任务契约/);
  assert.match(routing, /绝不伪造 `output_file`/);
  assert.match(routing, /首次审核：新建且单独成批/);
  assert.match(routing, /【Explore 最终方案原文文件】/);

  // 基于风险的 Reviewer 委派与条件式审核循环。
  assertRiskBasedReviewerPolicy("routing", routing);
  assert.match(
    routing,
    /本次决定需要\s*`?reviewer`?\s*时，才执行首次审核/,
    "routing: first review runs only when reviewer is needed",
  );
  assert.match(
    routing,
    /本次需要 Reviewer 时，首次\s*`?reviewer`?\s*审核必须单独成批/,
    "routing: first review batch exception applies only when reviewer is needed",
  );
  assert.match(
    routing,
    /本次需要 Reviewer 时，Reviewer 未通过不得交付/,
    "routing: blocking delivery on failed review applies only when reviewer is needed",
  );
  assert.match(
    routing,
    /不创建 Worker，也不追加\s*`?reviewer`?/,
    "routing: read-only tasks create neither Worker nor Reviewer",
  );
  assert.match(
    routing,
    /需要独立检查时委派\s*`?reviewer`?，决定不委派时相信 Worker 自检与交接报告/,
    "routing: verification duty does not duplicate Worker self-check",
  );
  assert.match(
    routing,
    /不构成对 Worker 改动的独立复核/,
    "routing: delivery checklist is not an independent re-check",
  );

  // 超时优先 resume 原 agent，而不是机械地重新委派。
  const timeoutResumeEntry = routing
    .split("\n")
    .find((line) => line.includes("超时优先 resume"));
  assert.ok(
    timeoutResumeEntry,
    "routing must include the timeout-prefers-resume entry",
  );
  assert.match(
    timeoutResumeEntry,
    /优先用真实 `agent_id`[^\n。]*本轮新 `label`[^\n。]*自包含 `prompt`[^\n。]*resume/,
    "routing: timeout prefers resuming with the real agent_id, a new label and a self-contained prompt",
  );
  for (const anchor of ["已有上下文", "部分结果", "文件改动"]) {
    assert.ok(
      timeoutResumeEntry.includes(anchor),
      `routing: timeout resume reuses ${anchor}`,
    );
  }
  assert.match(
    timeoutResumeEntry,
    /仍受 `execution\.task_timeout_sec` 约束的新运行/,
    "routing: timeout resume stays under execution.task_timeout_sec",
  );
  assert.match(
    timeoutResumeEntry,
    /不是绕过超时/,
    "routing: timeout resume does not bypass the timeout",
  );
  assert.match(
    timeoutResumeEntry,
    /不会自动重试[^\n。]*自动发起新 run/,
    "routing: extension neither retries nor starts a new run automatically",
  );
  assert.match(
    timeoutResumeEntry,
    /超时本身不是模型能力不足的证据/,
    "routing: timeout alone is not evidence of insufficient model capability",
  );
  assert.match(
    timeoutResumeEntry,
    /多次超时[^\n。]*无实质进展/,
    "routing: repeated timeouts without progress stop mechanical resume",
  );
  assert.match(
    timeoutResumeEntry,
    /需要拆分/,
    "routing: timeout guidance allows splitting the task",
  );
  assert.match(
    timeoutResumeEntry,
    /工具\/环境阻塞/,
    "routing: timeout guidance covers blocked tools or environment",
  );
  assert.match(
    timeoutResumeEntry,
    /配置不适用/,
    "routing: timeout guidance covers unsuitable configuration",
  );
  assert.match(
    timeoutResumeEntry,
    /不可 resume 时[^\n。]*携带完整 handoff 新建/,
    "routing: non-resumable timeouts create a new agent with a complete handoff",
  );
  assert.match(
    timeoutResumeEntry,
    /严禁虚构 ID/,
    "routing: timeout guidance forbids inventing agent IDs",
  );

  for (const forbidden of [
    "prepareArguments",
    "CREATE_SHAPE_HINT",
    "RESUME_OR_CREATE_HINT",
    'Validation failed for tool "Agent"',
    "```json",
    "## 当前启用的 Agent",
    "## 当前可用模型（委派候选）",
    "## Pi 运行时基础模型目录（仅供 sharp-write-model-pool 配置）",
  ]) {
    assert.equal(
      routing.includes(forbidden),
      false,
      `routing must not contain ${forbidden}`,
    );
  }
  assert.doesNotMatch(
    routing,
    /^#{1,6}\s*(?:当前启用的 Agent|当前可用模型|Pi 运行时基础模型目录)/m,
  );
  for (const pattern of legacyMandatoryExplorePatterns) {
    assert.doesNotMatch(
      routing,
      pattern,
      `routing must not keep legacy mandatory Explore rule ${pattern}`,
    );
  }
});

test("README and configuration reference accurately describe fixed sections and cache limits", () => {
  const documents = [
    ["README.md", "../README.md"],
    ["configuration.md", "../skills/sharp-help/references/configuration.md"],
  ] as const;
  const sectionNames = [
    "sharp_agents",
    "sharp_agents_agents",
    "sharp_agents_models",
    "sharp_agents_runtime_models",
  ];

  for (const [name, path] of documents) {
    const document = fs.readFileSync(new URL(path, import.meta.url), "utf8");
    assert.match(
      document,
      /`before_agent_start`/,
      `${name}: updates sections in before_agent_start`,
    );
    for (const section of sectionNames) {
      assert.ok(
        document.includes(`\`${section}\``),
        `${name}: names section key ${section}`,
      );
      assert.ok(
        document.includes(`<${section}>`),
        `${name}: names XML wrapper <${section}>`,
      );
    }
    assert.match(
      document,
      /四个键始终非空、不删除|四个键始终非空且不删除/,
      `${name}: fixed non-empty keys never deleted`,
    );
    assert.match(
      document,
      // Prettier 会按列宽填充表格单元格，允许单元格与竖线之间存在行内填充空格（不含换行）
      /`sharp_agents`[ \t]*\|[ \t]*纯静态 routing 契约/,
      `${name}: sharp_agents section is purely static`,
    );
    assert.match(document, /转义/, `${name}: documents XML escaping`);
    assert.match(document, /码点排序/, `${name}: documents code-point sorting`);
    assert.match(
      document,
      /section 名.*diff|按 transcript 中的 section 名 diff/,
      `${name}: Pi diffs sections by name`,
    );
    assert.match(
      document,
      /不返回 `systemPrompt`、不设置 `forceSystemPrompt`/,
      `${name}: no full prompt override`,
    );
    assert.match(
      document,
      /不(?:使用|用)内存 `lastSent` 跳过赋值/,
      `${name}: no in-memory lastSent skip`,
    );
    assert.match(
      document,
      /原生支持 mid-conversation system 消息/,
      `${name}: distinguishes native patch path`,
    );
    assert.match(document, /折叠/, `${name}: mentions folded fallback path`);
    assert.match(
      document,
      /仍可能缓存 miss/,
      `${name}: folded path can still miss cache`,
    );
    assert.match(
      document,
      /不能保证所有 provider (?:都)?缓存命中/,
      `${name}: never guarantees provider cache hits`,
    );
    assert.match(
      document,
      /先等待所有排队和运行中的任务结束，再(?:执行|手动)\s*`\/reload`/,
      `${name}: drain before reload`,
    );
    assert.match(
      document,
      /`model_calibrate` 是独立 section/,
      `${name}: model_calibrate stays independent`,
    );
    assert.match(
      document,
      /免 `\/reload`/,
      `${name}: model_calibrate reload-free`,
    );
    assert.match(
      document,
      /`scopedModels`/,
      `${name}: distinguishes live scopedModels refresh`,
    );
  }
});

test("init bootstrap prompt and resume error kinds match source branches across docs", () => {
  const routingContext = fs.readFileSync(
    new URL("../src/routing-context.ts", import.meta.url),
    "utf8",
  );
  const bootstrapFn = routingContext.match(
    /function buildModelPoolBootstrapSection\([\s\S]*?\n\}/,
  );
  assert.ok(bootstrapFn, "buildModelPoolBootstrapSection must exist");
  const bootstrapText = bootstrapFn[0];
  assert.ok(
    bootstrapText.includes("当前没有可委派候选"),
    "bootstrap prompt states no candidates",
  );
  assert.ok(
    bootstrapText.includes("/skill:sharp-write-model-pool"),
    "bootstrap prompt points to pool skill",
  );
  assert.ok(
    !bootstrapText.includes("回退"),
    "bootstrap prompt itself must not explain main Agent fallback conditions",
  );

  const toolSource = fs.readFileSync(
    new URL("../src/tool.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    toolSource,
    // Prettier 可能把 fail(...) 实参折行，断言只要求语句结构与关键实参一致
    /if \(existing\.projectTrusted && !ctx\.isProjectTrusted\(\)\) \{\s*fail\(\s*index,\s*"project_agent_denied",\s*"原运行需要项目信任，而该信任当前已不再有效",?\s*\);/,
    "source must classify lost project trust during resume as project_agent_denied",
  );
  const trustCheckIndex = toolSource.indexOf(
    "if (existing.projectTrusted && !ctx.isProjectTrusted())",
  );
  assert.ok(trustCheckIndex > 0);
  const trustCheckBlock = toolSource.slice(
    trustCheckIndex,
    toolSource.indexOf("}", trustCheckIndex) + 1,
  );
  assert.equal(
    trustCheckBlock.includes('"resume_unavailable"'),
    false,
    "trust denial must not return resume_unavailable",
  );
  assert.match(
    toolSource,
    /fail\(candidate\.index, "project_agent_denied", denied\)/,
    "confirmProjectAgents rejection must return project_agent_denied",
  );
  for (const reason of [
    "持久化子会话缺失",
    "不可变 prompt 快照已变更或已损坏",
    "不可变 prompt 快照缺失",
    "工作目录与原运行不同",
    "工作目录已不再有效",
  ]) {
    // Prettier 可能把 fail(...) 实参折行，断言只要求语句结构与关键实参一致
    assert.ok(
      new RegExp(
        'fail\\(\\s*index,\\s*"resume_unavailable",\\s*`' + reason,
      ).test(toolSource),
      `source must classify "${reason}" as resume_unavailable`,
    );
  }

  const readDoc = (path: string) =>
    fs.readFileSync(new URL(path, import.meta.url), "utf8");
  const readme = readDoc("../README.md");
  const initParagraph = readme
    .split("\n")
    .find((line) =>
      line.startsWith("用户级文件缺失且合并后的受信任项目配置也没有有效候选时"),
    );
  assert.ok(
    initParagraph,
    "README must describe when initialization prompt is shown",
  );
  const describedPromptContent = initParagraph.match(/提示会说明([^。\n]*)/);
  assert.ok(
    describedPromptContent,
    "README must describe initialization prompt content",
  );
  assert.ok(describedPromptContent[1]!.includes("当前没有可委派候选"));
  assert.equal(
    describedPromptContent[1]!.includes("回退"),
    false,
    "README must not claim init prompt states fallback conditions",
  );
  assert.match(
    initParagraph,
    /指引用户手动调用 `\/skill:sharp-write-model-pool`/,
  );
  assert.match(initParagraph, /不在初始化提示中重复嵌入/);

  const errorDocs = [
    ["README.md", readme],
    ["SKILL.md", readDoc("../skills/sharp-help/SKILL.md")],
    [
      "agents-and-skills.md",
      readDoc("../skills/sharp-help/references/agents-and-skills.md"),
    ],
  ] as const;
  const tableRow = (document: string, kind: string, name: string): string => {
    // Prettier 会按列宽填充表格单元格，行首匹配允许名称与竖线间存在填充空格
    const row = document
      .split("\n")
      .find((line) => new RegExp("^\\| `" + kind + "` *\\|").test(line));
    assert.ok(row, `${name}: missing table row for ${kind}`);
    return row;
  };
  for (const [name, document] of errorDocs) {
    const unavailableRow = tableRow(document, "resume_unavailable", name);
    assert.doesNotMatch(
      unavailableRow,
      /信任|确认/,
      `${name}: resume_unavailable must not cover project trust/confirmation`,
    );
    assert.match(
      unavailableRow,
      /会话/,
      `${name}: resume_unavailable covers missing session`,
    );
    assert.match(
      unavailableRow,
      /快照/,
      `${name}: resume_unavailable covers snapshot issues`,
    );
    assert.match(
      unavailableRow,
      /工作目录/,
      `${name}: resume_unavailable covers working directory issues`,
    );

    const deniedRow = tableRow(document, "project_agent_denied", name);
    assert.match(
      deniedRow,
      /信任/,
      `${name}: project_agent_denied covers project trust`,
    );
    assert.match(
      deniedRow,
      /确认/,
      `${name}: project_agent_denied covers execution confirmation`,
    );

    const timeoutRow = tableRow(document, "timeout", name);
    assert.match(
      timeoutRow,
      /优先用真实 `agent_id`[^\n。]*resume/,
      `${name}: timeout prefers resuming with the real agent_id`,
    );
    assert.match(
      timeoutRow,
      /本轮新 `label`/,
      `${name}: timeout resume uses a new label for this round`,
    );
    assert.match(
      timeoutRow,
      /自包含 `prompt`/,
      `${name}: timeout resume uses a self-contained prompt`,
    );
    for (const anchor of ["上下文", "部分结果", "文件改动"]) {
      assert.ok(
        timeoutRow.includes(anchor),
        `${name}: timeout resume reuses ${anchor}`,
      );
    }
    assert.match(
      timeoutRow,
      /仍受 `execution\.task_timeout_sec` 约束的新运行/,
      `${name}: timeout resume stays under execution.task_timeout_sec`,
    );
    assert.match(
      timeoutRow,
      /不是绕过超时/,
      `${name}: timeout resume does not bypass the timeout`,
    );
    assert.match(
      timeoutRow,
      /不会自动重试/,
      `${name}: extension does not retry automatically`,
    );
    assert.match(
      timeoutRow,
      /多次超时无实质进展/,
      `${name}: repeated timeouts without progress stop mechanical resume`,
    );
    assert.match(
      timeoutRow,
      /任务需要拆分/,
      `${name}: timeout guidance allows splitting the task`,
    );
    assert.match(
      timeoutRow,
      /工具\/环境阻塞/,
      `${name}: timeout guidance covers blocked tools or environment`,
    );
    assert.match(
      timeoutRow,
      /配置不适用/,
      `${name}: timeout guidance covers unsuitable configuration`,
    );
    assert.match(
      timeoutRow,
      /不可 resume 时携带完整 handoff 新建/,
      `${name}: non-resumable timeouts create a new agent with a complete handoff`,
    );
    assert.match(
      timeoutRow,
      /超时本身不是模型能力不足的证据/,
      `${name}: timeout alone is not evidence of insufficient model capability`,
    );
    assert.doesNotMatch(
      timeoutRow,
      /缩小任务或调整配置后重新委派/,
      `${name}: timeout row must not regress to the legacy re-delegate wording`,
    );
  }
});

test("model-tag example parses with the project TOML parser and has exact tags", () => {
  const example = parse(
    fs.readFileSync(
      new URL("../examples/model-tag.toml", import.meta.url),
      "utf8",
    ),
    { unsafeKeyBehaviour: "throw" },
  ) as { models?: Record<string, { tags?: unknown }> };
  assert.deepEqual(Object.keys(example), ["models"]);
  assert.ok(example.models);
  assert.deepEqual(Object.keys(example.models), ["kimi-coding/k3.1-pro"]);
  const entry = example.models["kimi-coding/k3.1-pro"];
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry), ["tags"]);
  assert.deepEqual(entry.tags, ["图片识别"]);
});

test("model_pool example has valid exact combinations and scalar model levels without tags", () => {
  type ModelPoolExampleEntry = {
    model: string;
    thinking: string;
    level: string;
    label: string;
    modalities: string[];
  };
  const example = parse(
    fs.readFileSync(
      new URL("../examples/model_pool.toml", import.meta.url),
      "utf8",
    ),
    { unsafeKeyBehaviour: "throw" },
  ) as { models?: Record<string, ModelPoolExampleEntry> };
  assert.deepEqual(Object.keys(example), ["models"]);
  assert.ok(example.models);
  assert.deepEqual(Object.keys(example.models).sort(), [
    "k3.1-pro-high",
    "k3.1-pro-low",
    "small-model-low",
  ]);

  const sortedFields = ["label", "level", "modalities", "model", "thinking"];
  for (const [key, entry] of Object.entries(example.models)) {
    assert.deepEqual(Object.keys(entry).sort(), sortedFields, key);
    assert.equal(typeof entry.model, "string", key);
    assert.match(entry.model, /^[^/]+\/.+/, key);
    assert.ok(
      ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
        entry.thinking,
      ),
      key,
    );
    assert.ok(["M0", "M1", "M2", "M3"].includes(entry.level), key);
    assert.equal(entry.label, key);
    assert.equal(
      key,
      `${entry.model.slice(entry.model.indexOf("/") + 1)}-${entry.thinking}`,
    );
    assert.ok(Array.isArray(entry.modalities), key);
    assert.ok(
      entry.modalities.every(
        (value) => typeof value === "string" && value.length > 0,
      ),
      key,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(entry, "tags"),
      false,
      key,
    );
  }
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(example.models).map(([key, entry]) => [key, entry.level]),
    ),
    { "k3.1-pro-high": "M2", "k3.1-pro-low": "M1", "small-model-low": "M0" },
  );
  const combinations = Object.values(example.models).map(
    (entry) => `${entry.model}\0${entry.thinking}`,
  );
  assert.equal(new Set(combinations).size, combinations.length);

  const low = example.models["k3.1-pro-low"];
  const high = example.models["k3.1-pro-high"];
  assert.ok(low);
  assert.ok(high);
  assert.equal(low.model, "kimi-coding/k3.1-pro");
  assert.equal(low.thinking, "low");
  assert.equal(high.model, low.model);
  assert.equal(high.thinking, "high");
  assert.notEqual(low.level, high.level);

  const tags = parse(
    fs.readFileSync(
      new URL("../examples/model-tag.toml", import.meta.url),
      "utf8",
    ),
    { unsafeKeyBehaviour: "throw" },
  ) as { models?: Record<string, { tags?: unknown }> };
  assert.deepEqual(tags.models?.["kimi-coding/k3.1-pro"]?.tags, ["图片识别"]);
  assert.equal(Object.prototype.hasOwnProperty.call(low, "tags"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(high, "tags"), false);
});

test("all packaged skill directories follow sharp-* naming and frontmatter identity rules", () => {
  const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
  const directoryNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const expected of [
    "sharp-help",
    "sharp-log-exploration",
    "sharp-write-model-pool",
    "sharp-write-model-calibrate",
  ]) {
    assert.ok(
      directoryNames.includes(expected),
      `Missing packaged skill directory ${expected}`,
    );
  }

  const names: string[] = [];
  for (const directoryName of directoryNames) {
    const skillPath = `${skillsDir}/${directoryName}/SKILL.md`;
    assert.equal(
      fs.existsSync(skillPath),
      true,
      `Missing SKILL.md in ${directoryName}`,
    );
    const { frontmatter } = parseFrontmatter(
      fs.readFileSync(skillPath, "utf8"),
    );
    assert.equal(
      frontmatter.name,
      directoryName,
      `${directoryName}: frontmatter name must match directory`,
    );
    assert.equal(typeof frontmatter.name, "string");
    assert.match(
      frontmatter.name as string,
      /^sharp-[a-z0-9]+(?:-[a-z0-9]+)*$/,
    );
    names.push(frontmatter.name as string);
  }
  assert.equal(
    new Set(names).size,
    names.length,
    "Skill frontmatter names must be unique",
  );
});

test("Pi loads packaged skills without diagnostics and preserves model invocation settings", () => {
  const skillsDir = fileURLToPath(new URL("../skills", import.meta.url));
  const directoryNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const result = loadSkillsFromDir({ dir: skillsDir, source: "local" });
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.skills.length, directoryNames.length);
  assert.deepEqual(
    result.skills.map((skill) => skill.name).sort(),
    directoryNames,
  );

  const byName = new Map(result.skills.map((skill) => [skill.name, skill]));
  assert.equal(
    byName.get("sharp-write-model-pool")?.disableModelInvocation,
    true,
  );
  assert.equal(byName.get("sharp-help")?.disableModelInvocation, false);
  assert.equal(
    byName.get("sharp-log-exploration")?.disableModelInvocation,
    false,
  );
  assert.equal(
    byName.get("sharp-write-model-calibrate")?.disableModelInvocation,
    false,
  );
});

test("sharp-log-exploration declares explicit frontmatter identity and model invocation", () => {
  const content = fs.readFileSync(
    new URL("../skills/sharp-log-exploration/SKILL.md", import.meta.url),
    "utf8",
  );
  const { frontmatter } = parseFrontmatter(content);
  assert.equal(frontmatter.name, "sharp-log-exploration");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      frontmatter,
      "disable-model-invocation",
    ),
    true,
  );
  assert.equal(frontmatter["disable-model-invocation"], false);
  assert.equal(typeof frontmatter.description, "string");
  assert.ok((frontmatter.description as string).trim().length > 0);
});

test("sharp-write-model-calibrate calibration-path script resolves TOML paths with exact encoding", async (t) => {
  const agentDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-calibrate-path-"),
  );
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const scriptPath = fileURLToPath(
    new URL(
      "../skills/sharp-write-model-calibrate/scripts/calibration-path.mjs",
      import.meta.url,
    ),
  );
  const vectors: Array<[string, string]> = [
    ["k3.1-pro", "k3.1-pro.toml"],
    ["Foo", "%46oo.toml"],
    ["foo", "foo.toml"],
    ["con", "%63on.toml"],
    ["vendor/Model:A", "vendor%2F%4Dodel%3A%41.toml"],
    ["../outside", "..%2Foutside.toml"],
    ['<>:"/\\|?*', "%3C%3E%3A%22%2F%5C%7C%3F%2A.toml"],
  ];
  for (const [modelId, expectedFileName] of vectors) {
    const { stdout } = await execFileAsync(process.execPath, [
      scriptPath,
      "--model-id",
      modelId,
      "--agent-dir",
      agentDir,
    ]);
    assert.equal(
      stdout.trim(),
      path.join(
        path.resolve(agentDir),
        "sharp-agents",
        "calibrate",
        expectedFileName,
      ),
    );
  }

  const envAgentDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "sharp-calibrate-env-"),
  );
  t.after(() => fs.rmSync(envAgentDir, { recursive: true, force: true }));
  const { stdout: envStdout } = await execFileAsync(
    process.execPath,
    [scriptPath, "--model-id", "k3.1-pro"],
    { env: { ...process.env, PI_CODING_AGENT_DIR: envAgentDir } },
  );
  assert.equal(
    envStdout.trim(),
    path.join(
      path.resolve(envAgentDir),
      "sharp-agents",
      "calibrate",
      "k3.1-pro.toml",
    ),
  );

  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, "--agent-dir", agentDir]),
    (error: unknown) => {
      const code = (error as { code?: number | string }).code;
      return typeof code === "number" && code !== 0;
    },
  );
});

test("sharp-write-model-calibrate SKILL.md documents TOML three-key contract and reload-free updates", () => {
  const skill = fs.readFileSync(
    new URL("../skills/sharp-write-model-calibrate/SKILL.md", import.meta.url),
    "utf8",
  );
  const { frontmatter } = parseFrontmatter(skill);
  assert.equal(frontmatter.name, "sharp-write-model-calibrate");
  assert.equal(frontmatter["disable-model-invocation"], false);
  assert.equal(typeof frontmatter.description, "string");
  assert.ok((frontmatter.description as string).includes("pi-sharp-agents"));

  for (const key of ["`common`", "`main`", "`subagent`"]) {
    assert.ok(skill.includes(key), `Missing key ${key}`);
  }
  assert.ok(skill.includes("sharp-agents/calibrate"));
  assert.ok(skill.includes("无需 `/reload`"));
  assert.match(skill, /`\/reload`[^\n]*会取消所有排队和运行中的任务/);
  assert.match(skill, /先等待所有排队和运行中的任务结束/);
  assert.doesNotMatch(skill, /征得[^。\n]*确认/);
  assert.ok(skill.includes("k3.1-pro.toml"));
  assert.ok(skill.includes("%46oo.toml"));
  assert.ok(!/写入\s*<agentDir>\/model-calibrate/.test(skill));
});
