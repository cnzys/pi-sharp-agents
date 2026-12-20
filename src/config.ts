import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";
import {
	CONFIG_VERSION,
	DEFAULT_MAX_CONCURRENCY,
	DEFAULT_MAX_TASKS_PER_CALL,
	DEFAULT_TASK_TIMEOUT_SEC,
	MAX_CONCURRENCY,
	MAX_TASKS_PER_CALL,
	MODEL_INFO_VERSION,
	TASK_DIFFICULTIES,
	THINKING_LEVELS,
} from "./constants.ts";
import type {
	ConfigPaths,
	ConfigSnapshot,
	ExecutionConfig,
	LoadedConfiguration,
	ModelInfo,
	TaskDifficulty,
	ThinkingLevel,
} from "./types.ts";

export interface LoadConfigurationOptions {
	agentDir?: string;
	projectTrusted?: boolean;
}

const AGENT_SCOPES = ["user", "project", "both"] as const;
const MODEL_INFO_FIELDS = new Set([
	"model", "thinking", "difficulty", "label", "signature_capabilities", "modalities",
]);
const REMOVED_MODEL_INFO_FIELDS = ["billing_type", "size", "strengths", "excluded_tasks", "notes", "thinking_levels"] as const;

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

function validateVersion(
	table: Record<string, unknown>,
	filePath: string,
	expectedVersion: number,
	requireExplicit = false,
): void {
	if (!hasOwn(table, "version")) {
		if (requireExplicit) throw new Error(`${filePath}: version is required; schema v1 must be migrated to v2 (one exact model + thinking per entry)`);
		return;
	}
	const version = table.version;
	if (expectedVersion === MODEL_INFO_VERSION && version === 1) {
		throw new Error(`${filePath}: model_info version 1 is no longer supported; migrate to version 2 with exact model + thinking entries`);
	}
	if (typeof version !== "number" || !Number.isInteger(version) || version !== expectedVersion) {
		throw new Error(`${filePath}: version must be the integer ${expectedVersion}`);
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

function applyConfig(
	execution: ExecutionConfig,
	table: Record<string, unknown>,
	filePath: string,
): { scopedAgents: string[]; hasScopedAgents: true } | { hasScopedAgents: false } {
	validateVersion(table, filePath, CONFIG_VERSION);

	let hasScopedAgents = false;
	let scopedAgents: string[] | undefined;
	if (hasOwn(table, "scoped_agents")) {
		if (!isTable(table.scoped_agents)) {
			throw new Error(`${filePath}: scoped_agents must be a table`);
		}
		if (hasOwn(table.scoped_agents, "enabled")) {
			scopedAgents = parseScopedAgents(table.scoped_agents.enabled, filePath);
			hasScopedAgents = true;
		}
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

	return hasScopedAgents && scopedAgents !== undefined
		? { scopedAgents, hasScopedAgents: true }
		: { hasScopedAgents: false };
}

/** Only remove the first provider prefix; modelId may itself contain slashes and hyphens. */
export function modelInfoLabel(model: string, thinking: ThinkingLevel): string {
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

function parseModelInfoFile(filePath: string): Record<string, ModelInfo> {
	const table = readToml(filePath);
	if (!table) return {};
	validateVersion(table, filePath, MODEL_INFO_VERSION, true);
	if (!hasOwn(table, "models")) return {};
	if (!isTable(table.models)) throw new Error(`${filePath}: models must be a table`);

	const models: Record<string, ModelInfo> = {};
	for (const [label, rawEntry] of Object.entries(table.models)) {
		if (!isTable(rawEntry)) throw new Error(`${filePath}: models."${label}" must be a table`);
		for (const field of Object.keys(rawEntry)) {
			if (!MODEL_INFO_FIELDS.has(field)) {
				if ((REMOVED_MODEL_INFO_FIELDS as readonly string[]).includes(field)) {
					throw new Error(`${filePath}: models."${label}".${field} was removed in v2; migrate to exact model + thinking entries`);
				}
				throw new Error(`${filePath}: models."${label}".${field} is an unknown v2 field`);
			}
		}
		const model = requireNonEmptyString(rawEntry, "model", label, filePath);
		const firstSlash = model.indexOf("/");
		if (firstSlash <= 0 || firstSlash === model.length - 1) {
			throw new Error(`${filePath}: models."${label}".model must be an exact provider/modelId`);
		}
		const thinking = requireNonEmptyString(rawEntry, "thinking", label, filePath);
		if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) {
			throw new Error(`${filePath}: models."${label}".thinking must be one of ${THINKING_LEVELS.join(", ")}`);
		}
		const difficulty = requireNonEmptyString(rawEntry, "difficulty", label, filePath);
		if (!TASK_DIFFICULTIES.includes(difficulty as TaskDifficulty)) {
			throw new Error(`${filePath}: models."${label}".difficulty must be one of ${TASK_DIFFICULTIES.join(", ")}`);
		}
		const entryLabel = requireNonEmptyString(rawEntry, "label", label, filePath);
		const expectedLabel = modelInfoLabel(model, thinking as ThinkingLevel);
		if (label !== entryLabel || label !== expectedLabel) {
			throw new Error(`${filePath}: table key, label and derived modelInfo-label must match: expected "${expectedLabel}"`);
		}
		models[label] = {
			model,
			thinking: thinking as ThinkingLevel,
			difficulty: difficulty as TaskDifficulty,
			label,
			signatureCapabilities: stringArray(rawEntry, "signature_capabilities", [], label, filePath),
			modalities: stringArray(rawEntry, "modalities", ["text"], label, filePath),
		};
	}
	return models;
}

function validateMergedModelInfos(models: Record<string, ModelInfo>, filePath: string): void {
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
		userModelInfo: path.join(userRoot, "model_info.toml"),
		projectModelInfo: path.join(projectRoot, "model_info.toml"),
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

		const userConfig = readToml(paths.userConfig);
		if (userConfig) {
			const scoped = applyConfig(execution, userConfig, paths.userConfig);
			if (scoped.hasScopedAgents) scopedAgents = scoped.scopedAgents;
		}

		let projectConfig: Record<string, unknown> | undefined;
		if (options.projectTrusted) {
			projectConfig = readToml(paths.projectConfig);
			if (projectConfig) {
				if (hasOwn(projectConfig, "scoped_agents")) {
					throw new Error(`${paths.projectConfig}: project-level scoped_agents is not allowed`);
				}
				applyConfig(execution, projectConfig, paths.projectConfig);
			}
		}

		const modelInfos = parseModelInfoFile(paths.userModelInfo);
		if (options.projectTrusted) {
			const projectInfos = parseModelInfoFile(paths.projectModelInfo);
			for (const [label, info] of Object.entries(projectInfos)) {
				const previous = modelInfos[label];
				if (previous && (previous.model !== info.model || previous.thinking !== info.thinking)) {
					throw new Error(`${paths.projectModelInfo}: label "${label}" conflicts with user-level model_info.toml`);
				}
				modelInfos[label] = info;
			}
		}
		validateMergedModelInfos(modelInfos, `${paths.userModelInfo} + ${paths.projectModelInfo}`);

		const snapshot: ConfigSnapshot = {
			version: CONFIG_VERSION,
			execution,
			paths,
			...(scopedAgents !== undefined ? { scopedAgents } : {}),
		};
		return { snapshot, modelInfos };
	} catch (error) {
		return {
			modelInfos: {},
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
