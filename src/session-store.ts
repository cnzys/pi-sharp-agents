import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  NESTED_DELEGATION_TOOLS,
  RECORD_VERSION,
  SUBAGENT_DELEGATION_NOTICE,
} from "./constants.ts";
import type {
  AgentDefinition,
  AgentRecord,
  AgentSnapshot,
  ThinkingLevel,
} from "./types.ts";

const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const BLOCKED_CHILD_TOOLS = new Set<string>(NESTED_DELEGATION_TOOLS);

/**
 * 本进程已写入的输出文件指纹：outputPath → sha1(content)，用于跳过重复的同步读比较。
 * 输出文件是扩展自有文件，外部篡改不在支持范围内；外部删除仍会被存在性检查兜住。
 */
const writtenOutputFingerprints = new Map<string, string>();

function outputFingerprint(content: string): string {
  return createHash("sha1").update(content, "utf8").digest("hex");
}

function subagentTools(tools: string[] | undefined): string[] | undefined {
  return tools?.filter((tool) => !BLOCKED_CHILD_TOOLS.has(tool));
}

function subagentSystemPrompt(prompt: string): string {
  if (prompt.includes(SUBAGENT_DELEGATION_NOTICE)) return prompt;
  const base = prompt.trimEnd();
  return base
    ? `${base}\n\n${SUBAGENT_DELEGATION_NOTICE}`
    : SUBAGENT_DELEGATION_NOTICE;
}

function encodeBase32(value: number, length: number): string {
  let result = "";
  for (let index = 0; index < length; index++) {
    result = BASE32[value % 32] + result;
    value = Math.floor(value / 32);
  }
  return result;
}

/** 在不引入运行时依赖的前提下，生成可排序、对 CLI 安全的 agent ID。 */
export function newAgentId(now = Date.now()): string {
  const random = randomBytes(12);
  let value = 0n;
  for (const byte of random) value = (value << 8n) | BigInt(byte);
  let suffix = "";
  for (let index = 0; index < 16; index++) {
    suffix = BASE32[Number(value % 32n)] + suffix;
    value /= 32n;
  }
  return `agent-${encodeBase32(now, 10)}${suffix}`;
}

export function assertStorageId(value: string, label: string): void {
  if (!SESSION_ID_PATTERN.test(value))
    throw new Error(`${label} 含不支持的字符：${value}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`无效的 agent 记录：缺少 ${field}`);
  return value;
}

/** 读取在 `aid` 改名为 `label` 之前写入的旧记录，然后移除该遗留字段。 */
function migrateLegacyLabel(value: Record<string, unknown>): void {
  if (typeof value.label !== "string" && typeof value.aid === "string")
    value.label = value.aid;
  delete value.aid;
}

export function validateAgentRecord(
  value: unknown,
  expectedPath?: string,
): AgentRecord {
  if (!isRecord(value)) throw new Error("无效的 agent 记录：期望一个对象");
  if (value.version !== RECORD_VERSION)
    throw new Error(`不支持的 agent 记录版本：${String(value.version)}`);
  const record = value;
  migrateLegacyLabel(record);
  if (Array.isArray(record.runs)) {
    for (const run of record.runs) if (isRecord(run)) migrateLegacyLabel(run);
  }
  const agentRecord = record as unknown as AgentRecord;
  requireString(agentRecord.id, "id");
  assertStorageId(agentRecord.id, "agent ID");
  requireString(agentRecord.ownerParentSessionId, "ownerParentSessionId");
  assertStorageId(agentRecord.ownerParentSessionId, "父会话 ID");
  requireString(agentRecord.label, "label");
  requireString(agentRecord.agentType, "agentType");
  requireString(agentRecord.requestedModel, "requestedModel");
  requireString(agentRecord.requestedThinking, "requestedThinking");
  requireString(agentRecord.cwd, "cwd");
  requireString(agentRecord.snapshotPath, "snapshotPath");
  requireString(agentRecord.recordPath, "recordPath");
  requireString(agentRecord.sessionDir, "sessionDir");
  if (!Number.isInteger(agentRecord.runCount) || agentRecord.runCount < 0)
    throw new Error("无效的 agent 记录：runCount");
  if (!Array.isArray(agentRecord.runs))
    throw new Error("无效的 agent 记录：runs");
  if (!isRecord(agentRecord.agentSnapshot))
    throw new Error("无效的 agent 记录：agentSnapshot");
  requireString(
    agentRecord.agentSnapshot.systemPrompt,
    "agentSnapshot.systemPrompt",
  );
  if (
    expectedPath &&
    path.resolve(agentRecord.recordPath) !== path.resolve(expectedPath)
  ) {
    throw new Error("无效的 agent 记录：recordPath 与其存储位置不一致");
  }
  return agentRecord;
}

function atomicWrite(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows ACL 与 POSIX 权限模式并非一一对应。
    }
  } finally {
    try {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    } catch {
      // 保留原有的写入错误（如果有）。
    }
  }
}

export function atomicWriteText(filePath: string, content: string): void {
  atomicWrite(filePath, content);
}

export interface CreateRecordInput {
  parentSessionId: string;
  parentSessionFile?: string;
  label: string;
  definition: AgentDefinition;
  model: string;
  thinking: ThinkingLevel;
  contextWindow?: number;
  cwd: string;
  projectTrusted: boolean;
  id?: string;
}

export class SessionStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private agentDirectory(parentSessionId: string, agentId: string): string {
    assertStorageId(parentSessionId, "父会话 ID");
    assertStorageId(agentId, "agent ID");
    return path.join(this.root, parentSessionId, "agents", agentId);
  }

  createRecord(input: CreateRecordInput): AgentRecord {
    const id = input.id ?? newAgentId();
    const sessionDir = this.agentDirectory(input.parentSessionId, id);
    if (fs.existsSync(sessionDir)) throw new Error(`agent ID 冲突：${id}`);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const snapshotPath = path.join(sessionDir, "prompt.md");
    const recordPath = path.join(sessionDir, "record.json");
    const systemPrompt = subagentSystemPrompt(input.definition.systemPrompt);
    const tools = subagentTools(input.definition.tools);
    const snapshot: AgentSnapshot = {
      name: input.definition.name,
      description: input.definition.description,
      ...(tools ? { tools: [...tools] } : {}),
      systemPrompt,
      source: input.definition.source,
      filePath: input.definition.filePath,
    };
    atomicWrite(snapshotPath, systemPrompt);
    const record: AgentRecord = {
      version: RECORD_VERSION,
      id,
      ownerParentSessionId: input.parentSessionId,
      ...(input.parentSessionFile
        ? { ownerParentSessionFile: input.parentSessionFile }
        : {}),
      label: input.label,
      agentType: input.definition.name,
      requestedModel: input.model,
      requestedThinking: input.thinking,
      ...(input.contextWindow !== undefined
        ? { contextWindow: input.contextWindow }
        : {}),
      cwd: input.cwd,
      snapshotPath,
      recordPath,
      sessionDir,
      runCount: 0,
      createdAt: new Date().toISOString(),
      agentSnapshot: snapshot,
      runs: [],
      projectTrusted: input.projectTrusted,
    };
    this.saveRecord(record);
    return record;
  }

  ensureSubagentRestrictions(record: AgentRecord): void {
    const systemPrompt = subagentSystemPrompt(
      record.agentSnapshot.systemPrompt,
    );
    const tools = subagentTools(record.agentSnapshot.tools);
    const promptChanged = systemPrompt !== record.agentSnapshot.systemPrompt;
    const toolsChanged =
      tools !== undefined &&
      tools.join("\0") !== record.agentSnapshot.tools?.join("\0");
    if (!promptChanged && !toolsChanged) return;
    const previousSystemPrompt = record.agentSnapshot.systemPrompt;
    const previousTools = record.agentSnapshot.tools;
    const previousSnapshot = promptChanged
      ? fs.readFileSync(record.snapshotPath, "utf8")
      : undefined;
    record.agentSnapshot.systemPrompt = systemPrompt;
    if (tools !== undefined) record.agentSnapshot.tools = [...tools];
    try {
      if (promptChanged) atomicWrite(record.snapshotPath, systemPrompt);
      this.saveRecord(record);
    } catch (error) {
      record.agentSnapshot.systemPrompt = previousSystemPrompt;
      if (previousTools === undefined) delete record.agentSnapshot.tools;
      else record.agentSnapshot.tools = [...previousTools];
      if (promptChanged && previousSnapshot !== undefined) {
        try {
          atomicWrite(record.snapshotPath, previousSnapshot);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `规范化子代理记录失败，且恢复其 prompt 快照也失败：${error instanceof Error ? error.message : String(error)}；${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
          );
        }
      }
      throw error;
    }
  }

  loadRecord(recordPath: string): AgentRecord {
    const resolved = path.resolve(recordPath);
    const relative = path.relative(this.root, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("agent 记录位于 sharp-agents 存储根之外");
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(resolved, "utf8"));
    const record = validateAgentRecord(parsed, resolved);
    for (const run of record.runs) {
      if (typeof run.output !== "string") {
        if (typeof run.outputPath === "string" && run.outputPath.length > 0) {
          try {
            run.output = fs.readFileSync(run.outputPath, "utf8");
          } catch {
            run.output = "";
          }
        } else {
          run.output = "";
        }
      }
    }
    return record;
  }

  saveRecord(record: AgentRecord): void {
    validateAgentRecord(record, record.recordPath);
    for (const run of record.runs) {
      if (typeof run.output === "string" && run.output.length > 0) {
        const safeRunIndex = String(run.runIndex).replace(
          /[^A-Za-z0-9._-]/g,
          "_",
        );
        const outputPath = path.join(
          record.sessionDir,
          "runs",
          `run-${safeRunIndex}-output.md`,
        );
        const fingerprint = outputFingerprint(run.output);
        const cached = writtenOutputFingerprints.get(outputPath);
        if (cached === fingerprint) {
          // 内容未变：只做一次廉价的存在性检查，文件缺失才重写。
          if (!fs.existsSync(outputPath))
            atomicWriteText(outputPath, run.output);
        } else if (cached === undefined) {
          // 本进程首次写该路径（例如 /resume 后重建）：保持原语义，读一次比较。
          let existingOutput: string | undefined;
          try {
            existingOutput = fs.readFileSync(outputPath, "utf8");
          } catch {
            // 输出文件缺失或不可读时，由下方逻辑重写。
          }
          if (existingOutput !== run.output)
            atomicWriteText(outputPath, run.output);
        } else {
          atomicWriteText(outputPath, run.output);
        }
        writtenOutputFingerprints.set(outputPath, fingerprint);
        run.outputPath = outputPath;
      } else {
        delete run.outputPath;
      }
    }
    const persistable = {
      ...record,
      runs: record.runs.map((run) => {
        const copy: Record<string, unknown> = { ...run };
        delete copy.output;
        return copy;
      }),
    };
    atomicWrite(record.recordPath, `${JSON.stringify(persistable, null, 2)}\n`);
  }

  cloneForParent(
    source: AgentRecord,
    parentSessionId: string,
    parentSessionFile?: string,
  ): AgentRecord {
    if (!fs.existsSync(source.snapshotPath))
      throw new Error("不可变 agent prompt 快照缺失");
    const id = newAgentId();
    const sessionDir = this.agentDirectory(parentSessionId, id);
    if (fs.existsSync(sessionDir)) throw new Error(`agent ID 冲突：${id}`);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const snapshotPath = path.join(sessionDir, "prompt.md");
    const recordPath = path.join(sessionDir, "record.json");
    const systemPrompt = subagentSystemPrompt(
      source.agentSnapshot.systemPrompt,
    );
    const tools = subagentTools(source.agentSnapshot.tools);
    fs.copyFileSync(
      source.snapshotPath,
      snapshotPath,
      fs.constants.COPYFILE_EXCL,
    );
    if (systemPrompt !== source.agentSnapshot.systemPrompt)
      atomicWrite(snapshotPath, systemPrompt);
    try {
      fs.chmodSync(snapshotPath, 0o600);
    } catch {
      // Windows 上尽力而为。
    }
    const {
      sessionFile: _sessionFile,
      ownerParentSessionFile: _ownerParentSessionFile,
      ...sourceWithoutSession
    } = source;
    const record: AgentRecord = {
      ...sourceWithoutSession,
      id,
      ownerParentSessionId: parentSessionId,
      ...(parentSessionFile
        ? { ownerParentSessionFile: parentSessionFile }
        : {}),
      snapshotPath,
      recordPath,
      sessionDir,
      createdAt: new Date().toISOString(),
      agentSnapshot: {
        ...source.agentSnapshot,
        ...(tools ? { tools: [...tools] } : {}),
        systemPrompt,
      },
      runs: source.runs.map((run) => ({
        ...run,
        activities: [...run.activities],
      })),
      sourceAgentId: source.id,
    };
    this.saveRecord(record);
    return record;
  }
}
