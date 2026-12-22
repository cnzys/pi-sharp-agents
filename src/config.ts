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
	TASK_DIFFICULTIES,
	THINKING_LEVELS,
} from "./constants.ts";
import type {
	ConfigPaths,
	ConfigSnapshot,
	ExecutionConfig,
	LoadedConfiguration,
	ModelPoolEntry,
	ModelPoolExclusions,
	TaskDifficulty,
	ThinkingLevel,
} from "./types.ts";

export interface LoadConfigurationOptions {
	agentDir?: string;
	projectTrusted?: boolean;
}

const AGENT_SCOPES = ["user", "project", "both"] as const;
const MODEL_POOL_FIELDS = new Set([
	"model", "thinking", "max_supported_task_difficulty", "label", "modalities",
]);
const MODEL_TAG_FIELDS = new Set(["tags"]);
const MODEL_POOL_CONFIG_FIELDS = new Set(["excluded_models", "excluded_prefixes"]);

function isTable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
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
		throw new Error(`Cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}

	try {
		return parse(source, { unsafeKeyBehaviour: "throw" });
	} catch (error) {
		throw new Error(`Cannot parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function validateConfigVersion(table: Record<string, unknown>, filePath: string): void {
	if (!hasOwn(table, "version")) return;
	const version = table.version;
	if (typeof version !== "number" || !Number.isInteger(version) || version !== CONFIG_VERSION) {
		throw new Error(`${filePath}: version must be the integer ${CONFIG_VERSION}`);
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
	if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${filePath}: execution.${key} must be an integer in ${minimum}..${maximum}`);
	}
	return value;
}

function parseScopedAgents(value: unknown, filePath: string): string[] {
	if (!Array.isArray(value)) {
		throw new Error(`${filePath}: scoped_agents.enabled must be an array of non-empty strings`);
	}
	const enabled: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0) {
			throw new Error(`${filePath}: scoped_agents.enabled must contain only non-empty strings`);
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
	return source.startsWith("npm:") || source.startsWith("git:") || source.startsWith("https://");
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
		throw new Error(`${filePath}: subagent.extensions invalid file URL "${source}": expected file:///absolute/path (or use a local path like ./relative.ts)`);
	}
	try {
		const url = new URL(source);
		if (/%2f|%5c/i.test(url.pathname)) throw new Error("encoded path separators are not allowed");
		const resolved = fileURLToPath(url);
		if (!path.isAbsolute(resolved)) throw new Error("expected an absolute path");
		return resolved;
	} catch (error) {
		throw new Error(`${filePath}: subagent.extensions invalid file URL "${source}": ${error instanceof Error ? error.message : String(error)}`);
	}
}

function assertAllowedLocalSource(source: string, filePath: string): void {
	if (WINDOWS_DRIVE_PATTERN.test(source)) return;
	if (URI_SCHEME_PATTERN.test(source) || SCP_SOURCE_PATTERN.test(source) || MISSING_COLON_REMOTE_TYPO_PATTERN.test(source)) {
		throw new Error(`${filePath}: subagent.extensions has unsupported source "${source}"; expected npm:, git:, https://, file://, or a local path (use ./ for relative paths containing ':' or '@', and git:... instead of SCP git@host:...)`);
	}
}

function parseSubagentExtensions(value: unknown, filePath: string): string[] {
	if (!Array.isArray(value)) {
		throw new Error(`${filePath}: subagent.extensions must be an array of non-empty, trimmed strings`);
	}
	const configDir = path.dirname(filePath);
	const extensions: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string" || item.trim().length === 0 || item !== item.trim() || /[\r\n\0]/.test(item)) {
			throw new Error(`${filePath}: subagent.extensions must contain only non-empty, trimmed, single-line strings`);
		}
		if (item.startsWith("builtin:")) {
			throw new Error(`${filePath}: Pi built-in extensions load automatically; remove builtin: entries from subagent.extensions`);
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

function configStringArray(table: Record<string, unknown>, key: string, filePath: string): string[] {
	const value = table[key];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0 || item !== item.trim() || /[\r\n\0]/.test(item))) {
		throw new Error(`${filePath}: model_pool.${key} must be a string array of non-empty, trimmed strings`);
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
			throw new Error(`${filePath}: scoped_agents must be a table`);
		}
		if (hasOwn(table.scoped_agents, "enabled")) {
			scopedAgents = parseScopedAgents(table.scoped_agents.enabled, filePath);
			hasScopedAgents = true;
		}
	}

	if (hasOwn(table, "subagent")) {
		if (!isTable(table.subagent)) {
			throw new Error(`${filePath}: subagent must be a table`);
		}
		if (hasOwn(table.subagent, "extensions")) {
			subagentExtensions = parseSubagentExtensions(table.subagent.extensions, filePath);
		}
	}

	let modelPoolExclusions: ModelPoolExclusions | undefined;
	if (hasOwn(table, "model_pool")) {
		if (!isTable(table.model_pool)) {
			throw new Error(`${filePath}: model_pool must be a table`);
		}
		for (const field of Object.keys(table.model_pool)) {
			if (!MODEL_POOL_CONFIG_FIELDS.has(field)) {
				throw new Error(`${filePath}: model_pool.${field} is an unknown [model_pool] config field`);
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
			throw new Error(`${filePath}: execution must be a table`);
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
		execution.taskTimeoutSec = integerInRange(raw, "task_timeout_sec", execution.taskTimeoutSec, 1, 86400, filePath);

		if (hasOwn(raw, "agent_scope")) {
			if (typeof raw.agent_scope !== "string" || !AGENT_SCOPES.includes(raw.agent_scope as (typeof AGENT_SCOPES)[number])) {
				throw new Error(`${filePath}: execution.agent_scope must be "user", "project", or "both"`);
			}
			execution.agentScope = raw.agent_scope as ExecutionConfig["agentScope"];
		}
		if (hasOwn(raw, "confirm_project_agents")) {
			if (typeof raw.confirm_project_agents !== "boolean") {
				throw new Error(`${filePath}: execution.confirm_project_agents must be a boolean`);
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

/** Only remove the first provider prefix; modelId may itself contain slashes and hyphens. */
export function modelPoolLabel(model: string, thinking: ThinkingLevel): string {
	const firstSlash = model.indexOf("/");
	return `${model.slice(firstSlash + 1)}-${thinking}`;
}

function requireNonEmptyString(table: Record<string, unknown>, key: string, modelKey: string, filePath: string): string {
	const value = table[key];
	if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim() || /[\r\n\0]/.test(value)) {
		throw new Error(`${filePath}: models."${modelKey}".${key} is required and must be a non-empty, trimmed string`);
	}
	return value;
}

function stringArray(table: Record<string, unknown>, key: string, fallback: string[], modelKey: string, filePath: string): string[] {
	if (!hasOwn(table, key)) return [...fallback];
	const value = table[key];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0 || item !== item.trim() || /[\r\n\0]/.test(item))) {
		throw new Error(`${filePath}: models."${modelKey}".${key} must be a string array of non-empty, trimmed strings`);
	}
	return [...value] as string[];
}

function parseMaxSupportedTaskDifficulty(value: unknown, modelKey: string, filePath: string): TaskDifficulty {
	if (typeof value !== "string" || !TASK_DIFFICULTIES.includes(value as TaskDifficulty)) {
		throw new Error(`${filePath}: models."${modelKey}".max_supported_task_difficulty is required and must be one of ${TASK_DIFFICULTIES.join(", ")} (single string, not an array)`);
	}
	return value as TaskDifficulty;
}

function isExactModelKey(modelKey: string): boolean {
	const firstSlash = modelKey.indexOf("/");
	return modelKey === modelKey.trim()
		&& firstSlash > 0
		&& firstSlash < modelKey.length - 1
		&& !/[\r\n\0]/.test(modelKey);
}

/** Runtime tags come only from the user-level model-tag.toml. */
export function parseModelTagsFile(filePath: string): Map<string, string[]> {
	const table = readToml(filePath);
	const tagsByModel = new Map<string, string[]>();
	if (!table) return tagsByModel;
	for (const field of Object.keys(table)) {
		if (field !== "models") {
			throw new Error(`${filePath}: ${field} is an unknown model_tag field`);
		}
	}
	if (!hasOwn(table, "models")) return tagsByModel;
	if (!isTable(table.models)) throw new Error(`${filePath}: models must be a table`);

	for (const [modelKey, rawEntry] of Object.entries(table.models)) {
		const entryPath = `${filePath}: models."${modelKey}"`;
		if (!isExactModelKey(modelKey)) {
			throw new Error(`${entryPath} key must be an exact provider/modelId`);
		}
		if (!isTable(rawEntry)) throw new Error(`${entryPath} must be a table`);
		for (const field of Object.keys(rawEntry)) {
			if (!MODEL_TAG_FIELDS.has(field)) {
				throw new Error(`${entryPath}.${field} is an unknown model_tag field`);
			}
		}
		if (!hasOwn(rawEntry, "tags")) {
			throw new Error(`${entryPath}.tags is required and must be a string array of non-empty, trimmed strings`);
		}
		tagsByModel.set(modelKey, stringArray(rawEntry, "tags", [], modelKey, filePath));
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
			throw new Error(`${filePath}: ${field} is an unknown top-level model_pool field`);
		}
	}
	if (!hasOwn(table, "models")) return {};
	if (!isTable(table.models)) throw new Error(`${filePath}: models must be a table`);

	const models: Record<string, ModelPoolEntry> = {};
	for (const [label, rawEntry] of Object.entries(table.models)) {
		if (!isTable(rawEntry)) throw new Error(`${filePath}: models."${label}" must be a table`);
		for (const field of Object.keys(rawEntry)) {
			if (!MODEL_POOL_FIELDS.has(field)) {
				throw new Error(`${filePath}: models."${label}".${field} is an unknown model_pool field`);
			}
		}
		const model = requireNonEmptyString(rawEntry, "model", label, filePath);
		if (!isExactModelKey(model)) {
			throw new Error(`${filePath}: models."${label}".model must be an exact provider/modelId`);
		}
		const thinking = requireNonEmptyString(rawEntry, "thinking", label, filePath);
		if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) {
			throw new Error(`${filePath}: models."${label}".thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		}
		const maxSupportedTaskDifficulty = parseMaxSupportedTaskDifficulty(rawEntry.max_supported_task_difficulty, label, filePath);
		const entryLabel = requireNonEmptyString(rawEntry, "label", label, filePath);
		const expectedLabel = modelPoolLabel(model, thinking as ThinkingLevel);
		if (label !== entryLabel || label !== expectedLabel) {
			throw new Error(`${filePath}: table key, label and derived model-pool label must match: expected "${expectedLabel}"`);
		}
		models[label] = {
			model,
			thinking: thinking as ThinkingLevel,
			maxSupportedTaskDifficulty,
			label,
			tags: [...(tagsByModel.get(model) ?? [])],
			modalities: stringArray(rawEntry, "modalities", ["text"], label, filePath),
		};
	}
	return models;
}

function validateMergedModelPoolEntries(models: Record<string, ModelPoolEntry>, filePath: string): void {
	const combinations = new Map<string, string>();
	for (const info of Object.values(models)) {
		// Exact IDs are case-sensitive; whitespace was rejected during parsing.
		const combination = JSON.stringify([info.model, info.thinking]);
		const previous = combinations.get(combination);
		if (previous !== undefined) {
			throw new Error(`${filePath}: duplicate model + thinking combination for ${info.model} + ${info.thinking} (labels "${previous}" and "${info.label}")`);
		}
		combinations.set(combination, info.label);
	}
}

export function getConfigPaths(cwd: string, agentDir: string = getAgentDir()): ConfigPaths {
	const userRoot = path.join(path.resolve(agentDir), "sharp-agents");
	const projectRoot = path.join(path.resolve(cwd), CONFIG_DIR_NAME, "sharp-agents");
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

export function loadConfiguration(cwd: string, options: LoadConfigurationOptions = {}): LoadedConfiguration {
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
			if (applied.subagentExtensions !== undefined) subagentExtensions = applied.subagentExtensions;
			if (applied.modelPoolExclusions !== undefined) modelPoolExclusions = applied.modelPoolExclusions;
		}

		let projectConfig: Record<string, unknown> | undefined;
		if (options.projectTrusted) {
			projectConfig = readToml(paths.projectConfig);
			if (projectConfig) {
				if (hasOwn(projectConfig, "scoped_agents")) {
					throw new Error(`${paths.projectConfig}: project-level scoped_agents is not allowed`);
				}
				if (hasOwn(projectConfig, "subagent")) {
					throw new Error(`${paths.projectConfig}: project-level subagent is not allowed`);
				}
				if (hasOwn(projectConfig, "model_pool")) {
					throw new Error(`${paths.projectConfig}: project-level model_pool table in config.toml is not allowed`);
				}
				applyConfig(execution, projectConfig, paths.projectConfig);
			}
		}

		const tagsByModel = parseModelTagsFile(paths.userModelTags);
		const modelPoolEntries = parseModelPoolFile(paths.userModelPool, tagsByModel);
		if (options.projectTrusted) {
			const projectModelPoolEntries = parseModelPoolFile(paths.projectModelPool, tagsByModel);
			for (const [label, info] of Object.entries(projectModelPoolEntries)) {
				const previous = modelPoolEntries[label];
				if (previous && (previous.model !== info.model || previous.thinking !== info.thinking)) {
					throw new Error(`${paths.projectModelPool}: label "${label}" conflicts with user-level model_pool.toml`);
				}
				modelPoolEntries[label] = info;
			}
		}
		validateMergedModelPoolEntries(modelPoolEntries, `${paths.userModelPool} + ${paths.projectModelPool}`);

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
