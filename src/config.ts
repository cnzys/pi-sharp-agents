import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";
import {
  CONFIG_VERSION,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_TASKS_PER_CALL,
  DEFAULT_TASK_TIMEOUT_SEC,
  MAX_CONCURRENCY,
  MAX_TASKS_PER_CALL,
  MODEL_LEVELS,
  THINKING_LEVELS,
} from "./constants.ts";
import type {
  ConfigPaths,
  ConfigSnapshot,
  ExecutionConfig,
  LoadedConfiguration,
  ModelLevel,
  ModelPoolEntry,
  ModelPoolExclusions,
  ThinkingLevel,
} from "./types.ts";

export interface LoadConfigurationOptions {
  agentDir?: string;
  projectTrusted?: boolean;
}

const AGENT_SCOPES = ["user", "project", "both"] as const;
const MODEL_POOL_FIELDS = new Set([
  "model",
  "thinking",
  "level",
  "label",
  "modalities",
]);
const MODEL_TAG_FIELDS = new Set(["tags"]);
const MODEL_POOL_CONFIG_FIELDS = new Set([
  "excluded_models",
  "excluded_prefixes",
]);

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function hasOwn(table: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function readToml(filePath: string): Record<string, unknown> | undefined {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(
      `无法读取 ${filePath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }

  try {
    return parse(source, { unsafeKeyBehaviour: "throw" });
  } catch (error) {
    throw new Error(
      `无法解析 ${filePath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateConfigVersion(
  table: Record<string, unknown>,
  filePath: string,
): void {
  if (!hasOwn(table, "version")) return;
  const version = table.version;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version !== CONFIG_VERSION
  ) {
    throw new Error(`${filePath}: version 必须是整数 ${CONFIG_VERSION}`);
  }
}

function integerInRange(
  table: Record<string, unknown>,
  key: string,
  fallback: number,
  minimum: number,
  maximum: number,
  filePath: string,
): number {
  if (!hasOwn(table, key)) return fallback;
  const value = table[key];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new Error(
      `${filePath}: execution.${key} 必须是 ${minimum}..${maximum} 范围内的整数`,
    );
  }
  return value;
}

function parseScopedAgents(value: unknown, filePath: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${filePath}: scoped_agents.enabled 必须是非空字符串数组`);
  }
  const enabled: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${filePath}: scoped_agents.enabled 只能包含非空字符串`);
    }
    const name = item.trim();
    if (!seen.has(name)) {
      seen.add(name);
      enabled.push(name);
    }
  }
  return enabled;
}

const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:[\\/]/;
const SCP_SOURCE_PATTERN = /^[^/@\\~]+@[^/@\\:]+:/;
const MISSING_COLON_REMOTE_TYPO_PATTERN = /^(?:https?|ssh)\/\//i;

function isNonLocalExtensionSource(source: string): boolean {
  return (
    source.startsWith("npm:") ||
    source.startsWith("git:") ||
    source.startsWith("https://")
  );
}

function resolveExtensionSource(source: string, configDir: string): string {
  if (isNonLocalExtensionSource(source)) return source;
  if (source === "~") return os.homedir();
  if (source.startsWith("~/") || source.startsWith("~\\")) {
    return path.resolve(os.homedir(), source.slice(2));
  }
  return path.resolve(configDir, source);
}

function resolveFileUrlExtension(source: string, filePath: string): string {
  if (!source.startsWith("file://")) {
    throw new Error(
      `${filePath}: subagent.extensions 含无效的 file URL "${source}"：需要 file:///绝对路径（或使用像 ./relative.ts 这样的本地路径）`,
    );
  }
  try {
    const url = new URL(source);
    if (/%2f|%5c/i.test(url.pathname))
      throw new Error("不允许编码的路径分隔符");
    const resolved = fileURLToPath(url);
    if (!path.isAbsolute(resolved)) throw new Error("需要绝对路径");
    return resolved;
  } catch (error) {
    throw new Error(
      `${filePath}: subagent.extensions 含无效的 file URL "${source}"：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function assertAllowedLocalSource(source: string, filePath: string): void {
  if (WINDOWS_DRIVE_PATTERN.test(source)) return;
  if (
    URI_SCHEME_PATTERN.test(source) ||
    SCP_SOURCE_PATTERN.test(source) ||
    MISSING_COLON_REMOTE_TYPO_PATTERN.test(source)
  ) {
    throw new Error(
      `${filePath}: subagent.extensions 含不支持的来源 "${source}"；需要 npm:、git:、https://、file:// 或本地路径（含 ':' 或 '@' 的相对路径请使用 ./，SCP 形式 git@host:... 请改用 git:...）`,
    );
  }
}

function parseSubagentExtensions(value: unknown, filePath: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `${filePath}: subagent.extensions 必须是非空且已去除首尾空白的字符串数组`,
    );
  }
  const configDir = path.dirname(filePath);
  const extensions: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== "string" ||
      item.trim().length === 0 ||
      item !== item.trim() ||
      /[\r\n\0]/.test(item)
    ) {
      throw new Error(
        `${filePath}: subagent.extensions 只能包含非空、已去除首尾空白、单行的字符串`,
      );
    }
    if (item.startsWith("builtin:")) {
      throw new Error(
        `${filePath}: Pi 内置扩展会自动加载；请从 subagent.extensions 中移除 builtin: 条目`,
      );
    }
    let extension: string;
    if (item.startsWith("file:")) {
      extension = resolveFileUrlExtension(item, filePath);
    } else if (isNonLocalExtensionSource(item)) {
      extension = item;
    } else {
      assertAllowedLocalSource(item, filePath);
      extension = resolveExtensionSource(item, configDir);
    }
    if (!seen.has(extension)) {
      seen.add(extension);
      extensions.push(extension);
    }
  }
  return extensions;
}

function configStringArray(
  table: Record<string, unknown>,
  key: string,
  filePath: string,
): string[] {
  const value = table[key];
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        item.trim().length === 0 ||
        item !== item.trim() ||
        /[\r\n\0]/.test(item),
    )
  ) {
    throw new Error(
      `${filePath}: model_pool.${key} 必须是由非空、已去除首尾空白的字符串组成的数组`,
    );
  }
  return [...value] as string[];
}

function applyConfig(
  execution: ExecutionConfig,
  table: Record<string, unknown>,
  filePath: string,
): {
  scopedAgents?: string[];
  hasScopedAgents: boolean;
  subagentExtensions?: string[];
  modelPoolExclusions?: ModelPoolExclusions;
} {
  validateConfigVersion(table, filePath);

  let hasScopedAgents = false;
  let scopedAgents: string[] | undefined;
  let subagentExtensions: string[] | undefined;
  if (hasOwn(table, "scoped_agents")) {
    if (!isTable(table.scoped_agents)) {
      throw new Error(`${filePath}: scoped_agents 必须是表`);
    }
    if (hasOwn(table.scoped_agents, "enabled")) {
      scopedAgents = parseScopedAgents(table.scoped_agents.enabled, filePath);
      hasScopedAgents = true;
    }
  }

  if (hasOwn(table, "subagent")) {
    if (!isTable(table.subagent)) {
      throw new Error(`${filePath}: subagent 必须是表`);
    }
    if (hasOwn(table.subagent, "extensions")) {
      subagentExtensions = parseSubagentExtensions(
        table.subagent.extensions,
        filePath,
      );
    }
  }

  let modelPoolExclusions: ModelPoolExclusions | undefined;
  if (hasOwn(table, "model_pool")) {
    if (!isTable(table.model_pool)) {
      throw new Error(`${filePath}: model_pool 必须是表`);
    }
    for (const field of Object.keys(table.model_pool)) {
      if (!MODEL_POOL_CONFIG_FIELDS.has(field)) {
        throw new Error(
          `${filePath}: model_pool.${field} 是未知的 [model_pool] 配置字段`,
        );
      }
    }
    modelPoolExclusions = {
      excludedModels: hasOwn(table.model_pool, "excluded_models")
        ? configStringArray(table.model_pool, "excluded_models", filePath)
        : [],
      excludedPrefixes: hasOwn(table.model_pool, "excluded_prefixes")
        ? configStringArray(table.model_pool, "excluded_prefixes", filePath)
        : [],
    };
  }

  if (hasOwn(table, "execution")) {
    if (!isTable(table.execution)) {
      throw new Error(`${filePath}: execution 必须是表`);
    }
    const raw = table.execution;
    execution.maxTasksPerCall = integerInRange(
      raw,
      "max_tasks_per_call",
      execution.maxTasksPerCall,
      1,
      MAX_TASKS_PER_CALL,
      filePath,
    );
    execution.maxConcurrency = integerInRange(
      raw,
      "max_concurrency",
      execution.maxConcurrency,
      1,
      MAX_CONCURRENCY,
      filePath,
    );
    execution.taskTimeoutSec = integerInRange(
      raw,
      "task_timeout_sec",
      execution.taskTimeoutSec,
      1,
      86400,
      filePath,
    );

    if (hasOwn(raw, "agent_scope")) {
      if (
        typeof raw.agent_scope !== "string" ||
        !AGENT_SCOPES.includes(raw.agent_scope as (typeof AGENT_SCOPES)[number])
      ) {
        throw new Error(
          `${filePath}: execution.agent_scope 必须是 "user"、"project" 或 "both"`,
        );
      }
      execution.agentScope = raw.agent_scope as ExecutionConfig["agentScope"];
    }
    if (hasOwn(raw, "confirm_project_agents")) {
      if (typeof raw.confirm_project_agents !== "boolean") {
        throw new Error(
          `${filePath}: execution.confirm_project_agents 必须是布尔值`,
        );
      }
      execution.confirmProjectAgents = raw.confirm_project_agents;
    }
  }

  return {
    ...(hasScopedAgents && scopedAgents !== undefined ? { scopedAgents } : {}),
    hasScopedAgents,
    ...(subagentExtensions !== undefined ? { subagentExtensions } : {}),
    ...(modelPoolExclusions !== undefined ? { modelPoolExclusions } : {}),
  };
}

/** 只去除第一个 provider 前缀；modelId 本身可能包含斜杠和连字符。 */
export function modelPoolLabel(model: string, thinking: ThinkingLevel): string {
  const firstSlash = model.indexOf("/");
  return `${model.slice(firstSlash + 1)}-${thinking}`;
}

function requireNonEmptyString(
  table: Record<string, unknown>,
  key: string,
  modelKey: string,
  filePath: string,
): string {
  const value = table[key];
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    /[\r\n\0]/.test(value)
  ) {
    throw new Error(
      `${filePath}: models."${modelKey}".${key} 为必填，且必须是非空、已去除首尾空白的字符串`,
    );
  }
  return value;
}

function stringArray(
  table: Record<string, unknown>,
  key: string,
  fallback: string[],
  modelKey: string,
  filePath: string,
): string[] {
  if (!hasOwn(table, key)) return [...fallback];
  const value = table[key];
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        item.trim().length === 0 ||
        item !== item.trim() ||
        /[\r\n\0]/.test(item),
    )
  ) {
    throw new Error(
      `${filePath}: models."${modelKey}".${key} 必须是由非空、已去除首尾空白的字符串组成的数组`,
    );
  }
  return [...value] as string[];
}

function parseLevel(
  value: unknown,
  modelKey: string,
  filePath: string,
): ModelLevel {
  if (
    typeof value !== "string" ||
    !MODEL_LEVELS.includes(value as ModelLevel)
  ) {
    throw new Error(
      `${filePath}: models."${modelKey}".level 为必填，且必须是 M0、M1、M2、M3 之一（单个字符串，不是数组）`,
    );
  }
  return value as ModelLevel;
}

function isExactModelKey(modelKey: string): boolean {
  const firstSlash = modelKey.indexOf("/");
  return (
    modelKey === modelKey.trim() &&
    firstSlash > 0 &&
    firstSlash < modelKey.length - 1 &&
    !/[\r\n\0]/.test(modelKey)
  );
}

/** 运行时 tags 仅来自用户级 model-tag.toml。 */
export function parseModelTagsFile(filePath: string): Map<string, string[]> {
  const table = readToml(filePath);
  const tagsByModel = new Map<string, string[]>();
  if (!table) return tagsByModel;
  for (const field of Object.keys(table)) {
    if (field !== "models") {
      throw new Error(`${filePath}: ${field} 是未知的 model_tag 字段`);
    }
  }
  if (!hasOwn(table, "models")) return tagsByModel;
  if (!isTable(table.models)) throw new Error(`${filePath}: models 必须是表`);

  for (const [modelKey, rawEntry] of Object.entries(table.models)) {
    const entryPath = `${filePath}: models."${modelKey}"`;
    if (!isExactModelKey(modelKey)) {
      throw new Error(`${entryPath} 键必须是精确的 provider/modelId`);
    }
    if (!isTable(rawEntry)) throw new Error(`${entryPath} 必须是表`);
    for (const field of Object.keys(rawEntry)) {
      if (!MODEL_TAG_FIELDS.has(field)) {
        throw new Error(`${entryPath}.${field} 是未知的 model_tag 字段`);
      }
    }
    if (!hasOwn(rawEntry, "tags")) {
      throw new Error(
        `${entryPath}.tags 为必填，且必须是由非空、已去除首尾空白的字符串组成的数组`,
      );
    }
    tagsByModel.set(
      modelKey,
      stringArray(rawEntry, "tags", [], modelKey, filePath),
    );
  }
  return tagsByModel;
}

function parseModelPoolFile(
  filePath: string,
  tagsByModel: ReadonlyMap<string, string[]>,
): Record<string, ModelPoolEntry> {
  const table = readToml(filePath);
  if (!table) return {};
  for (const field of Object.keys(table)) {
    if (field !== "models") {
      throw new Error(`${filePath}: ${field} 是未知的顶层 model_pool 字段`);
    }
  }
  if (!hasOwn(table, "models")) return {};
  if (!isTable(table.models)) throw new Error(`${filePath}: models 必须是表`);

  const models: Record<string, ModelPoolEntry> = {};
  for (const [label, rawEntry] of Object.entries(table.models)) {
    if (!isTable(rawEntry))
      throw new Error(`${filePath}: models."${label}" 必须是表`);
    for (const field of Object.keys(rawEntry)) {
      if (!MODEL_POOL_FIELDS.has(field)) {
        throw new Error(
          `${filePath}: models."${label}".${field} 是未知的 model_pool 字段`,
        );
      }
    }
    const model = requireNonEmptyString(rawEntry, "model", label, filePath);
    if (!isExactModelKey(model)) {
      throw new Error(
        `${filePath}: models."${label}".model 必须是精确的 provider/modelId`,
      );
    }
    const thinking = requireNonEmptyString(
      rawEntry,
      "thinking",
      label,
      filePath,
    );
    if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) {
      throw new Error(
        `${filePath}: models."${label}".thinking 必须是以下之一：${THINKING_LEVELS.join(", ")}`,
      );
    }
    const level = parseLevel(rawEntry.level, label, filePath);
    const entryLabel = requireNonEmptyString(
      rawEntry,
      "label",
      label,
      filePath,
    );
    const expectedLabel = modelPoolLabel(model, thinking as ThinkingLevel);
    if (label !== entryLabel || label !== expectedLabel) {
      throw new Error(
        `${filePath}: 表键、label 与派生的模型池 label 必须一致：应为 "${expectedLabel}"`,
      );
    }
    models[label] = {
      model,
      thinking: thinking as ThinkingLevel,
      level,
      label,
      tags: [...(tagsByModel.get(model) ?? [])],
      modalities: stringArray(
        rawEntry,
        "modalities",
        ["text"],
        label,
        filePath,
      ),
    };
  }
  return models;
}

function validateMergedModelPoolEntries(
  models: Record<string, ModelPoolEntry>,
  filePath: string,
): void {
  const combinations = new Map<string, string>();
  for (const info of Object.values(models)) {
    // 精确 ID 区分大小写；空白字符已在解析阶段被拒绝。
    const combination = JSON.stringify([info.model, info.thinking]);
    const previous = combinations.get(combination);
    if (previous !== undefined) {
      throw new Error(
        `${filePath}: ${info.model} + ${info.thinking} 的 model + thinking 组合重复（label 为 "${previous}" 和 "${info.label}"）`,
      );
    }
    combinations.set(combination, info.label);
  }
}

export function getConfigPaths(
  cwd: string,
  agentDir: string = getAgentDir(),
): ConfigPaths {
  const userRoot = path.join(path.resolve(agentDir), "sharp-agents");
  const projectRoot = path.join(
    path.resolve(cwd),
    CONFIG_DIR_NAME,
    "sharp-agents",
  );
  return {
    userConfig: path.join(userRoot, "config.toml"),
    projectConfig: path.join(projectRoot, "config.toml"),
    userModelPool: path.join(userRoot, "model_pool.toml"),
    userModelTags: path.join(userRoot, "model-tag.toml"),
    projectModelPool: path.join(projectRoot, "model_pool.toml"),
    userAgentsDir: path.join(path.resolve(agentDir), "agents"),
    projectAgentsDir: path.join(path.resolve(cwd), CONFIG_DIR_NAME, "agents"),
    storageRoot: path.join(userRoot, "sessions"),
  };
}

export function loadConfiguration(
  cwd: string,
  options: LoadConfigurationOptions = {},
): LoadedConfiguration {
  const paths = getConfigPaths(cwd, options.agentDir);
  try {
    const execution: ExecutionConfig = {
      maxTasksPerCall: DEFAULT_MAX_TASKS_PER_CALL,
      maxConcurrency: DEFAULT_MAX_CONCURRENCY,
      taskTimeoutSec: DEFAULT_TASK_TIMEOUT_SEC,
      agentScope: "user",
      confirmProjectAgents: true,
    };
    let scopedAgents: string[] | undefined;
    let subagentExtensions: string[] | undefined;
    let modelPoolExclusions: ModelPoolExclusions | undefined;

    const userConfig = readToml(paths.userConfig);
    if (userConfig) {
      const applied = applyConfig(execution, userConfig, paths.userConfig);
      if (applied.hasScopedAgents) scopedAgents = applied.scopedAgents;
      if (applied.subagentExtensions !== undefined)
        subagentExtensions = applied.subagentExtensions;
      if (applied.modelPoolExclusions !== undefined)
        modelPoolExclusions = applied.modelPoolExclusions;
    }

    let projectConfig: Record<string, unknown> | undefined;
    if (options.projectTrusted) {
      projectConfig = readToml(paths.projectConfig);
      if (projectConfig) {
        if (hasOwn(projectConfig, "scoped_agents")) {
          throw new Error(`${paths.projectConfig}: 不允许项目级 scoped_agents`);
        }
        if (hasOwn(projectConfig, "subagent")) {
          throw new Error(`${paths.projectConfig}: 不允许项目级 subagent`);
        }
        if (hasOwn(projectConfig, "model_pool")) {
          throw new Error(
            `${paths.projectConfig}: 不允许在 config.toml 中配置项目级 model_pool 表`,
          );
        }
        applyConfig(execution, projectConfig, paths.projectConfig);
      }
    }

    const tagsByModel = parseModelTagsFile(paths.userModelTags);
    const modelPoolEntries = parseModelPoolFile(
      paths.userModelPool,
      tagsByModel,
    );
    if (options.projectTrusted) {
      const projectModelPoolEntries = parseModelPoolFile(
        paths.projectModelPool,
        tagsByModel,
      );
      for (const [label, info] of Object.entries(projectModelPoolEntries)) {
        const previous = modelPoolEntries[label];
        if (
          previous &&
          (previous.model !== info.model || previous.thinking !== info.thinking)
        ) {
          throw new Error(
            `${paths.projectModelPool}: label "${label}" 与用户级 model_pool.toml 冲突`,
          );
        }
        modelPoolEntries[label] = info;
      }
    }
    validateMergedModelPoolEntries(
      modelPoolEntries,
      `${paths.userModelPool} + ${paths.projectModelPool}`,
    );

    const snapshot: ConfigSnapshot = {
      version: CONFIG_VERSION,
      execution,
      modelPoolExclusions: {
        excludedModels: [...(modelPoolExclusions?.excludedModels ?? [])],
        excludedPrefixes: [...(modelPoolExclusions?.excludedPrefixes ?? [])],
      },
      subagentExtensions: subagentExtensions ?? [],
      paths,
      ...(scopedAgents !== undefined ? { scopedAgents } : {}),
    };
    return { snapshot, modelPoolEntries };
  } catch (error) {
    return {
      modelPoolEntries: {},
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
