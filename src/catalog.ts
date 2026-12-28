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
  return (
    ctx.scopedModels.length === 0 ||
    ctx.scopedModels.some((scoped) => modelKey(scoped.model) === key)
  );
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
  return (
    compareCodePoints(a.key, b.key) ||
    THINKING_LEVELS.indexOf(a.info.thinking) -
      THINKING_LEVELS.indexOf(b.info.thinking) ||
    compareCodePoints(a.info.label, b.info.label)
  );
}

/**
 * 可执行的配置条目是常规候选。只有当没有任何配置组合可执行时
 * （池为空或全部被孤儿化），才用当前合格主 Agent 的精确组合作为回退。
 */
export function buildModelCatalog(
  ctx: ModelCatalogContext,
  modelPoolEntries: Record<string, ModelPoolEntry>,
): CatalogEntry[] {
  const catalog: CatalogEntry[] = [];
  const seen = new Set<string>();
  for (const model of ctx.modelRegistry.getAvailable()) {
    const key = modelKey(model);
    if (!isInScope(ctx, key)) continue;
    const runtime = runtimeEntry(model);
    for (const info of Object.values(modelPoolEntries)) {
      if (info.model !== key || !runtime.thinkingLevels.includes(info.thinking))
        continue;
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

function buildMainAgentFallback(
  ctx: ModelCatalogContext,
): MainAgentFallbackCatalogEntry | undefined {
  if (!ctx.model || !ctx.thinkingLevel) return undefined;
  const key = modelKey(ctx.model);
  if (!isInScope(ctx, key)) return undefined;
  const model = ctx.modelRegistry
    .getAvailable()
    .find((candidate) => modelKey(candidate) === key);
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

/** 仅运行时查找，供 resume 使用；resume 有意忽略 model_pool。 */
export function resolveRuntimeModel(
  ctx: ModelCatalogContext,
  exactKey: string,
): ModelResolution {
  const entry = ctx.modelRegistry
    .getAvailable()
    .filter((model) => isInScope(ctx, modelKey(model)))
    .find((model) => modelKey(model) === exactKey);
  return entry
    ? { entry: runtimeEntry(entry) }
    : { error: `模型不可用，或不在 scoped models 范围内：${exactKey}` };
}

export function resolveModel(
  ctx: ModelCatalogContext,
  exactKey: string,
  thinking: ThinkingLevel,
  modelPoolEntries: Record<string, ModelPoolEntry>,
): ConfiguredModelResolution {
  const entry = buildModelCatalog(ctx, modelPoolEntries).find(
    (candidate) =>
      candidate.key === exactKey && candidate.info.thinking === thinking,
  );
  return entry
    ? { entry }
    : {
        error: `该 model + thinking 精确组合不是可用的已配置组合或合格的主 Agent 回退，或不在 scoped models 范围内：${exactKey} + ${thinking}`,
      };
}

export function effectiveModalities(entry: CatalogEntry): string[] {
  const runtimeModalities = new Set(entry.input);
  return entry.info.modalities.filter((modality) =>
    runtimeModalities.has(modality),
  );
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
  // 候选行有意省略 thinking_supported：委派要求从同一行复制精确的配置 thinking= 值，
  // 在此暴露完整的受支持级别列表会诱导把候选值与运行时基础模型目录混用。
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
