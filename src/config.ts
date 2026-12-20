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
	THINKING_LEVELS,
} from "./constants.ts";
import type {
	ConfigPaths,
	ConfigSnapshot,
	ExecutionConfig,
	LoadedConfiguration,
	ModelEvaluation,
	ThinkingLevel,
} from "./types.ts";

export interface LoadConfigurationOptions {
	agentDir?: string;
	projectTrusted?: boolean;
}

const BILLING_TYPES = ["local", "plan", "api"] as const;
const MODEL_SIZES = ["small", "medium", "large"] as const;
const DIFFICULTIES = ["L1", "L2", "L3"] as const;
const AGENT_SCOPES = ["user", "project", "both"] as const;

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

function validateVersion(table: Record<string, unknown>, filePath: string): void {
	const version = table.version ?? CONFIG_VERSION;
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

function applyConfig(
	execution: ExecutionConfig,
	table: Record<string, unknown>,
	filePath: string,
): { scopedAgents: string[]; hasScopedAgents: true } | { hasScopedAgents: false } {
	validateVersion(table, filePath);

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

function requireString(
	table: Record<string, unknown>,
	key: string,
	modelKey: string,
	filePath: string,
): string {
	const value = table[key];
	if (typeof value !== "string") {
		throw new Error(`${filePath}: models."${modelKey}".${key} is required and must be a string`);
	}
	return value;
}

function stringArray(
	table: Record<string, unknown>,
	key: string,
	fallback: string[] | undefined,
	modelKey: string,
	filePath: string,
): string[] {
	if (!hasOwn(table, key)) {
		if (fallback) return [...fallback];
		throw new Error(`${filePath}: models."${modelKey}".${key} is required and must be a string array`);
	}
	const value = table[key];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${filePath}: models."${modelKey}".${key} must be a string array`);
	}
	return [...value] as string[];
}

function parseEvaluationFile(filePath: string): Record<string, ModelEvaluation> {
	const table = readToml(filePath);
	if (!table) return {};
	validateVersion(table, filePath);
	if (!hasOwn(table, "models")) return {};
	if (!isTable(table.models)) {
		throw new Error(`${filePath}: models must be a table`);
	}

	const models: Record<string, ModelEvaluation> = {};
	for (const [modelKey, rawEntry] of Object.entries(table.models)) {
		const firstSlash = modelKey.indexOf("/");
		if (modelKey.trim() !== modelKey || firstSlash <= 0 || firstSlash === modelKey.length - 1) {
			throw new Error(`${filePath}: model evaluation keys must use a non-empty provider/modelId`);
		}
		if (!isTable(rawEntry)) {
			throw new Error(`${filePath}: models."${modelKey}" must be a table`);
		}

		const billingType = requireString(rawEntry, "billing_type", modelKey, filePath);
		if (!BILLING_TYPES.includes(billingType as (typeof BILLING_TYPES)[number])) {
			throw new Error(`${filePath}: models."${modelKey}".billing_type must be local, plan, or api`);
		}
		const size = requireString(rawEntry, "size", modelKey, filePath);
		if (!MODEL_SIZES.includes(size as (typeof MODEL_SIZES)[number])) {
			throw new Error(`${filePath}: models."${modelKey}".size must be small, medium, or large`);
		}
		const difficulties = stringArray(rawEntry, "difficulties", undefined, modelKey, filePath);
		if (difficulties.some((level) => !DIFFICULTIES.includes(level as (typeof DIFFICULTIES)[number]))) {
			throw new Error(`${filePath}: models."${modelKey}".difficulties contains an unsupported difficulty`);
		}
		const thinkingLevels = stringArray(rawEntry, "thinking_levels", undefined, modelKey, filePath);
		if (thinkingLevels.some((level) => !THINKING_LEVELS.includes(level as ThinkingLevel))) {
			throw new Error(`${filePath}: models."${modelKey}".thinking_levels contains an unsupported thinking level`);
		}
		if (hasOwn(rawEntry, "notes") && typeof rawEntry.notes !== "string") {
			throw new Error(`${filePath}: models."${modelKey}".notes must be a string`);
		}

		models[modelKey] = {
			billingType: billingType as ModelEvaluation["billingType"],
			size: size as ModelEvaluation["size"],
			modalities: stringArray(rawEntry, "modalities", ["text"], modelKey, filePath),
			difficulties: difficulties as ModelEvaluation["difficulties"],
			strengths: stringArray(rawEntry, "strengths", [], modelKey, filePath),
			excludedTasks: stringArray(rawEntry, "excluded_tasks", [], modelKey, filePath),
			thinkingLevels: thinkingLevels as ThinkingLevel[],
			notes: typeof rawEntry.notes === "string" ? rawEntry.notes : "",
		};
	}
	return models;
}

export function getConfigPaths(cwd: string, agentDir: string = getAgentDir()): ConfigPaths {
	const userRoot = path.join(path.resolve(agentDir), "sharp-agents");
	const projectRoot = path.join(path.resolve(cwd), CONFIG_DIR_NAME, "sharp-agents");
	return {
		userConfig: path.join(userRoot, "config.toml"),
		projectConfig: path.join(projectRoot, "config.toml"),
		userEvaluation: path.join(userRoot, "model_evaluation.toml"),
		projectEvaluation: path.join(projectRoot, "model_evaluation.toml"),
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

		const evaluations = parseEvaluationFile(paths.userEvaluation);
		if (options.projectTrusted) {
			Object.assign(evaluations, parseEvaluationFile(paths.projectEvaluation));
		}

		const snapshot: ConfigSnapshot = {
			version: CONFIG_VERSION,
			execution,
			paths,
			...(scopedAgents !== undefined ? { scopedAgents } : {}),
		};
		return { snapshot, evaluations };
	} catch (error) {
		return {
			evaluations: {},
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
