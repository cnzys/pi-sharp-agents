import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatAgentDiagnostics, type DiagnosticsState } from "../src/diagnostics.ts";
import type { ModelInfo } from "../src/types.ts";

function model(provider: string, id: string, input = ["text"]): Model<Api> {
	return { provider, id, input, reasoning: true, contextWindow: 1000 } as Model<Api>;
}

function info(modelId: string, thinking: ModelInfo["thinking"]): ModelInfo {
	return {
		model: modelId, thinking, difficulty: "L1", label: `${modelId.slice(modelId.indexOf("/") + 1)}-${thinking}`,
		modalities: ["text"], signatureCapabilities: [],
	};
}

test("diagnostics identify base runtime models, missing configuration and orphan combinations", () => {
	const configured = model("p", "configured");
	const missing = model("p", "org/missing");
	const unsupported = model("p", "text-only");
	const outOfScope = model("p", "scoped-out");
	const registeredUnavailable = model("p", "registered-unavailable");
	const all = [configured, missing, unsupported, outOfScope];
	const ctx = {
		modelRegistry: { getAvailable: () => all, getAll: () => [...all, registeredUnavailable] },
		scopedModels: [{ model: configured }, { model: missing }, { model: unsupported }],
		isProjectTrusted: () => false,
	} as unknown as ExtensionCommandContext;
	const state: DiagnosticsState = {
		registry: { agents: new Map(), diagnostics: [] },
		modelInfos: {
			"configured-low": info("p/configured", "low"),
			"missing-orphan-low": info("p/not-installed", "low"),
			"text-only-xhigh": info("p/text-only", "xhigh"),
			"scoped-out-low": info("p/scoped-out", "low"),
			"registered-unavailable-low": info("p/registered-unavailable", "low"),
		},
		records: [], recordDiagnostics: [], activeCount: 0, queuedCount: 0,
	};
	const text = formatAgentDiagnostics(ctx, state);
	assert.match(text, /Available model \+ thinking combinations/);
	assert.match(text, /model=p\/configured \| thinking=low \| difficulty=L1 \| label=configured-low/);
	assert.match(text, /missing model_info configuration[\s\S]*- p\/org\/missing/);
	assert.doesNotMatch(text, /missing model_info configuration[\s\S]*- p\/configured/);
	assert.match(text, /not-installed-low \| model=p\/not-installed \| thinking=low \| reason=model unregistered/);
	assert.match(text, /text-only-xhigh \| model=p\/text-only \| thinking=xhigh \| reason=thinking unsupported/);
	assert.match(text, /scoped-out-low \| model=p\/scoped-out \| thinking=low \| reason=out of scope/);
	assert.match(text, /registered-unavailable-low \| model=p\/registered-unavailable \| thinking=low \| reason=model unavailable/);
	assert.doesNotMatch(text, /billing=|size=|strengths=|excluded=|note=/);
});
