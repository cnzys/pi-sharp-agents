import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels as getPiSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelPoolLabel } from "./config.ts";
import { THINKING_LEVELS } from "./constants.ts";
import type {
	CatalogEntry,
	MainAgentFallbackCatalogEntry,
	ModelPoolEntry,
	ModelRuntimeEntry,
	ThinkingLevel,
} from "./types.ts";

export type ModelCatalogContext = Pick<
	ExtensionContext,
	"modelRegistry" | "scopedModels" | "model" | "thinkingLevel"
>;

export interface ModelResolution {
	entry?: ModelRuntimeEntry;
	error?: string;
}

export interface ConfiguredModelResolution {
	entry?: CatalogEntry;
	error?: string;
}

function inline(value: string): string {
	return value
		.replace(/\s*\r?\n\s*/g, " ")
		.replace(/\|/g, "\\|")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.trim();
}

export function modelKey(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export function getSupportedThinkingLevels(model: Model<Api>): ThinkingLevel[] {
	return getPiSupportedThinkingLevels(model) as ThinkingLevel[];
}

function isInScope(ctx: ModelCatalogContext, key: string): boolean {
	return ctx.scopedModels.length === 0 || ctx.scopedModels.some((scoped) => modelKey(scoped.model) === key);
}

function runtimeEntry(model: Model<Api>): ModelRuntimeEntry {
	return {
		provider: model.provider,
		id: model.id,
		key: modelKey(model),
		contextWindow: model.contextWindow,
		input: [...model.input],
		reasoning: model.reasoning,
		thinkingLevels: getSupportedThinkingLevels(model),
	};
}

export function compareCodePoints(a: string, b: string): number {
	const left = a[Symbol.iterator]();
	const right = b[Symbol.iterator]();
	while (true) {
		const nextLeft = left.next();
		const nextRight = right.next();
		if (nextLeft.done || nextRight.done) {
			return nextLeft.done ? (nextRight.done ? 0 : -1) : 1;
		}
		const leftPoint = nextLeft.value.codePointAt(0)!;
		const rightPoint = nextRight.value.codePointAt(0)!;
		if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1;
	}
}

function compareCatalogEntries(a: CatalogEntry, b: CatalogEntry): number {
	return compareCodePoints(a.key, b.key)
		|| THINKING_LEVELS.indexOf(a.info.thinking) - THINKING_LEVELS.indexOf(b.info.thinking)
		|| compareCodePoints(a.info.label, b.info.label);
}

/**
 * Executable configured entries are the normal candidates. Only when no
 * configured combination is executable (empty or fully orphaned pool) is the
 * eligible current main Agent exact combination used as a fallback.
 */
export function buildModelCatalog(ctx: ModelCatalogContext, modelPoolEntries: Record<string, ModelPoolEntry>): CatalogEntry[] {
	const catalog: CatalogEntry[] = [];
	const seen = new Set<string>();
	for (const model of ctx.modelRegistry.getAvailable()) {
		const key = modelKey(model);
		if (!isInScope(ctx, key)) continue;
		const runtime = runtimeEntry(model);
		for (const info of Object.values(modelPoolEntries)) {
			if (info.model !== key || !runtime.thinkingLevels.includes(info.thinking)) continue;
			const combination = JSON.stringify([info.model, info.thinking]);
			if (seen.has(combination)) continue;
			seen.add(combination);
			catalog.push({ ...runtime, source: "configured", info });
		}
	}
	if (catalog.length > 0) return catalog.sort(compareCatalogEntries);
	const fallback = buildMainAgentFallback(ctx);
	return fallback ? [fallback] : [];
}

function buildMainAgentFallback(ctx: ModelCatalogContext): MainAgentFallbackCatalogEntry | undefined {
	if (!ctx.model || !ctx.thinkingLevel) return undefined;
	const key = modelKey(ctx.model);
	if (!isInScope(ctx, key)) return undefined;
	const model = ctx.modelRegistry.getAvailable().find((candidate) => modelKey(candidate) === key);
	if (!model) return undefined;
	const runtime = runtimeEntry(model);
	if (!runtime.thinkingLevels.includes(ctx.thinkingLevel)) return undefined;
	return {
		...runtime,
		source: "main-agent-fallback",
		info: {
			model: key,
			thinking: ctx.thinkingLevel,
			label: modelPoolLabel(key, ctx.thinkingLevel),
			modalities: [...model.input],
		},
	};
}

/** Runtime-only lookup is used by resume, which deliberately ignores model_pool. */
export function resolveRuntimeModel(ctx: ModelCatalogContext, exactKey: string): ModelResolution {
	const entry = ctx.modelRegistry.getAvailable()
		.filter((model) => isInScope(ctx, modelKey(model)))
		.find((model) => modelKey(model) === exactKey);
	return entry
		? { entry: runtimeEntry(entry) }
		: { error: `Model is not available or is outside scoped models: ${exactKey}` };
}

export function resolveModel(
	ctx: ModelCatalogContext,
	exactKey: string,
	thinking: ThinkingLevel,
	modelPoolEntries: Record<string, ModelPoolEntry>,
): ConfiguredModelResolution {
	const entry = buildModelCatalog(ctx, modelPoolEntries).find(
		(candidate) => candidate.key === exactKey && candidate.info.thinking === thinking,
	);
	return entry
		? { entry }
		: { error: `Exact model + thinking combination is not an available configured combination or eligible main Agent fallback, or is outside scoped models: ${exactKey} + ${thinking}` };
}

export function effectiveModalities(entry: CatalogEntry): string[] {
	const runtimeModalities = new Set(entry.input);
	return entry.info.modalities.filter((modality) => runtimeModalities.has(modality));
}

export function formatCatalogLine(entry: CatalogEntry): string {
	const info = entry.info;
	const fields = [
		`model=${inline(info.model)}`,
		`thinking=${inline(info.thinking)}`,
		`source=${entry.source}`,
	];
	if (entry.source === "configured") {
		fields.push(`level=${inline(entry.info.level)}`);
	}
	// Candidate rows deliberately omit thinking_supported: delegation requires copying the
	// exact configured thinking= value from the same row, and exposing the full supported
	// level list here invites mixing candidate values with the runtime base model directory.
	fields.push(
		`label=${inline(info.label)}`,
		`context=${entry.contextWindow}`,
		`modalities=${effectiveModalities(entry).map(inline).join(",")}`,
	);
	if (entry.source === "configured") {
		fields.push(`tags=${entry.info.tags.map(inline).join(",")}`);
	}
	return fields.join(" | ");
}
