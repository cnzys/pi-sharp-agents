import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels as getPiSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CatalogEntry, ModelInfo, ThinkingLevel } from "./types.ts";

export type ModelCatalogContext = Pick<ExtensionContext, "modelRegistry" | "scopedModels">;

export interface ModelResolution {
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

export function buildModelCatalog(
	ctx: ModelCatalogContext,
	modelInfos: Record<string, ModelInfo>,
): CatalogEntry[] {
	const scopedKeys = new Set(ctx.scopedModels.map((scoped) => modelKey(scoped.model)));
	const hasScope = scopedKeys.size > 0;
	const catalog: CatalogEntry[] = [];
	const seen = new Set<string>();

	for (const model of ctx.modelRegistry.getAvailable()) {
		const key = modelKey(model);
		if (seen.has(key) || (hasScope && !scopedKeys.has(key))) continue;
		seen.add(key);
		const info = Object.prototype.hasOwnProperty.call(modelInfos, key) ? modelInfos[key] : undefined;
		catalog.push({
			provider: model.provider,
			id: model.id,
			key,
			contextWindow: model.contextWindow,
			input: [...model.input],
			reasoning: model.reasoning,
			thinkingLevels: getSupportedThinkingLevels(model),
			...(info !== undefined ? { info } : {}),
		});
	}
	return catalog;
}

export function resolveModel(
	ctx: ModelCatalogContext,
	exactKey: string,
	modelInfos: Record<string, ModelInfo>,
): ModelResolution {
	const entry = buildModelCatalog(ctx, modelInfos).find((candidate) => candidate.key === exactKey);
	return entry
		? { entry }
		: { error: `Model is not available or is outside scoped models: ${exactKey}` };
}

export function formatCatalogLine(entry: CatalogEntry): string {
	const fields = [inline(entry.key), `context=${entry.contextWindow}`, `thinking_supported=${entry.thinkingLevels.join(",")}`];
	if (!entry.info) {
		fields.push(
			`modalities=${entry.input.map(inline).join(",")}`,
			"info=missing",
		);
		return fields.join(" | ");
	}

	const info = entry.info;
	const runtimeModalities = new Set(entry.input);
	const runtimeThinking = new Set(entry.thinkingLevels);
	const modalities = info.modalities.filter((modality) => runtimeModalities.has(modality));
	const thinking = info.thinkingLevels.filter((level) => runtimeThinking.has(level));
	fields.push(
		`billing=${info.billingType}`,
		`size=${info.size}`,
		`modalities=${modalities.map(inline).join(",")}`,
		`strengths=${info.strengths.map(inline).join(",")}`,
		`excluded=${info.excludedTasks.map(inline).join(",")}`,
		`thinking=${thinking.map(inline).join(",")}`,
		`note=${inline(info.notes)}`,
	);
	return fields.join(" | ");
}
