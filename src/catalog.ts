import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels as getPiSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CatalogEntry, ModelEvaluation, ThinkingLevel } from "./types.ts";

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
	evaluations: Record<string, ModelEvaluation>,
): CatalogEntry[] {
	const scopedKeys = new Set(ctx.scopedModels.map((scoped) => modelKey(scoped.model)));
	const hasScope = scopedKeys.size > 0;
	const catalog: CatalogEntry[] = [];
	const seen = new Set<string>();

	for (const model of ctx.modelRegistry.getAvailable()) {
		const key = modelKey(model);
		if (seen.has(key) || (hasScope && !scopedKeys.has(key))) continue;
		seen.add(key);
		const evaluation = Object.prototype.hasOwnProperty.call(evaluations, key) ? evaluations[key] : undefined;
		catalog.push({
			provider: model.provider,
			id: model.id,
			key,
			contextWindow: model.contextWindow,
			input: [...model.input],
			reasoning: model.reasoning,
			thinkingLevels: getSupportedThinkingLevels(model),
			...(evaluation !== undefined ? { evaluation } : {}),
		});
	}
	return catalog;
}

export function resolveModel(
	ctx: ModelCatalogContext,
	exactKey: string,
	evaluations: Record<string, ModelEvaluation>,
): ModelResolution {
	const entry = buildModelCatalog(ctx, evaluations).find((candidate) => candidate.key === exactKey);
	return entry
		? { entry }
		: { error: `Model is not available or is outside scoped models: ${exactKey}` };
}

export function formatCatalogLine(entry: CatalogEntry): string {
	const fields = [inline(entry.key), `context=${entry.contextWindow}`];
	if (!entry.evaluation) {
		fields.push(
			`modalities=${entry.input.map(inline).join(",")}`,
			`thinking=${entry.thinkingLevels.join(",")}`,
			"evaluation=missing",
		);
		return fields.join(" | ");
	}

	const evaluation = entry.evaluation;
	const runtimeModalities = new Set(entry.input);
	const runtimeThinking = new Set(entry.thinkingLevels);
	const modalities = evaluation.modalities.filter((modality) => runtimeModalities.has(modality));
	const thinking = evaluation.thinkingLevels.filter((level) => runtimeThinking.has(level));
	fields.push(
		`billing=${evaluation.billingType}`,
		`size=${evaluation.size}`,
		`modalities=${modalities.map(inline).join(",")}`,
		`difficulty=${evaluation.difficulties.join(",")}`,
		`strengths=${evaluation.strengths.map(inline).join(",")}`,
		`excluded=${evaluation.excludedTasks.map(inline).join(",")}`,
		`thinking=${thinking.join(",")}`,
		`note=${inline(evaluation.notes)}`,
	);
	return fields.join(" | ");
}
