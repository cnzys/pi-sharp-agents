import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels as getPiSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CatalogEntry, ModelInfo, ThinkingLevel } from "./types.ts";

export type ModelCatalogContext = Pick<ExtensionContext, "modelRegistry" | "scopedModels">;

export interface ModelResolution {
	entry?: Omit<CatalogEntry, "info">;
	error?: string;
}

export interface ConfiguredModelResolution {
	entry?: CatalogEntry;
	error?: string;
}

function inline(value: string): string {
	return value.replace(/\s*\r?\n\s*/g, " ").replace(/\|/g, "\\|").trim();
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

function runtimeEntry(model: Model<Api>): Omit<CatalogEntry, "info"> {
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

/** Only configured, runtime-supported exact combinations are candidates for new delegation. */
export function buildModelCatalog(ctx: ModelCatalogContext, modelInfos: Record<string, ModelInfo>): CatalogEntry[] {
	const catalog: CatalogEntry[] = [];
	const seen = new Set<string>();
	for (const model of ctx.modelRegistry.getAvailable()) {
		const key = modelKey(model);
		if (!isInScope(ctx, key)) continue;
		const runtime = runtimeEntry(model);
		for (const info of Object.values(modelInfos)) {
			if (info.model !== key || !runtime.thinkingLevels.includes(info.thinking)) continue;
			const combination = JSON.stringify([info.model, info.thinking]);
			if (seen.has(combination)) continue;
			seen.add(combination);
			catalog.push({ ...runtime, info });
		}
	}
	return catalog;
}

/** Runtime-only lookup is used by resume, which deliberately ignores model_info. */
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
	modelInfos: Record<string, ModelInfo>,
): ConfiguredModelResolution {
	const entry = buildModelCatalog(ctx, modelInfos).find(
		(candidate) => candidate.key === exactKey && candidate.info.thinking === thinking,
	);
	return entry
		? { entry }
		: { error: `Exact model + thinking combination is not available, configured, or outside scoped models: ${exactKey} + ${thinking}` };
}

export function effectiveModalities(entry: CatalogEntry): string[] {
	const runtimeModalities = new Set(entry.input);
	return entry.info.modalities.filter((modality) => runtimeModalities.has(modality));
}

export function formatCatalogLine(entry: CatalogEntry): string {
	const info = entry.info;
	return [
		`model=${inline(info.model)}`,
		`thinking=${inline(info.thinking)}`,
		`difficulty=${inline(info.difficulty)}`,
		`label=${inline(info.label)}`,
		`context=${entry.contextWindow}`,
		`thinking_supported=${entry.thinkingLevels.join(",")}`,
		`modalities=${effectiveModalities(entry).map(inline).join(",")}`,
		`signature_capabilities=${info.signatureCapabilities.map(inline).join(",")}`,
	].join(" | ");
}
