import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parse } from "smol-toml";
import { SUBAGENT_ENV } from "./constants.ts";

export const MODEL_CALIBRATE_SECTION = "model_calibrate";

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const CALIBRATION_KEYS = ["common", "main", "subagent"] as const;

type CalibrationKey = (typeof CALIBRATION_KEYS)[number];

function percentEncodeAscii(character: string): string {
	return `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
}

/**
 * Keep common lowercase model IDs readable while producing safe, distinct
 * filenames on case-insensitive Windows file systems.
 */
export function encodeModelId(modelId: string): string {
	const isWindowsReserved = WINDOWS_RESERVED_NAME.test(modelId);

	return Array.from(modelId, (character, index) => {
		// encodeURIComponent leaves '*' and uppercase ASCII unchanged. Encode
		// both so filenames are valid on Windows and case-only IDs cannot collide.
		if ((isWindowsReserved && index === 0) || /^[A-Z*]$/.test(character)) {
			return percentEncodeAscii(character);
		}
		return encodeURIComponent(character);
	}).join("");
}

export function getCalibrationFileName(modelId: string): string {
	return `${encodeModelId(modelId)}.toml`;
}

export function getCalibrationFilePath(calibrationDir: string, modelId: string): string {
	return join(calibrationDir, getCalibrationFileName(modelId));
}

function isTable(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function parseCalibrationSource(source: string): Partial<Record<CalibrationKey, string>> {
	const root: unknown = parse(source.replace(/^\uFEFF/, ""), { unsafeKeyBehaviour: "throw" });
	if (!isTable(root)) {
		throw new Error("Calibration TOML root must be a table");
	}

	for (const key of Object.keys(root)) {
		if (!(CALIBRATION_KEYS as readonly string[]).includes(key)) {
			throw new Error(`Unknown calibration key "${key}" (allowed: common, main, subagent)`);
		}
	}

	const result: Partial<Record<CalibrationKey, string>> = {};
	for (const key of CALIBRATION_KEYS) {
		if (!(key in root)) continue;
		const value = root[key];
		if (typeof value !== "string") {
			throw new Error(`Calibration key "${key}" must be a string`);
		}
		result[key] = value;
	}
	return result;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Create the extension with an explicit directory so its behavior can be
 * tested without changing the real Pi agent directory.
 */
export function createModelCalibrateExtension(calibrationDir: string): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		let lastReportedError: string | undefined;

		const reportError = (ctx: ExtensionContext, message: string): void => {
			if (message === lastReportedError) return;
			lastReportedError = message;

			if (ctx.hasUI) {
				ctx.ui.notify(`model-calibrate: ${message}`, "error");
			} else {
				console.error(`[model-calibrate] ${message}`);
			}
		};

		pi.on("session_start", async (_event, ctx) => {
			try {
				await mkdir(calibrationDir, { recursive: true });
				lastReportedError = undefined;
			} catch (error) {
				reportError(ctx, `Failed to create ${calibrationDir}: ${formatError(error)}`);
			}
		});

		pi.on("before_agent_start", async (event, ctx) => {
			const { model, sections } = event.systemPromptOptions;
			const modelId = model?.id;

			if (!modelId) {
				delete sections[MODEL_CALIBRATE_SECTION];
				return;
			}

			// Read on every run so edits take effect without reloading Pi.
			const isSubagent = process.env[SUBAGENT_ENV] === "1";
			const filePath = getCalibrationFilePath(calibrationDir, modelId);

			try {
				const source = await readFile(filePath, "utf8");
				const calibration = parseCalibrationSource(source);
				const parts = (isSubagent
					? [calibration.common, calibration.subagent]
					: [calibration.common, calibration.main])
					.map((value) => value?.trim() ?? "")
					.filter((value) => value.length > 0);

				if (parts.length > 0) {
					sections[MODEL_CALIBRATE_SECTION] = parts.join("\n\n");
				} else {
					delete sections[MODEL_CALIBRATE_SECTION];
				}
				lastReportedError = undefined;
			} catch (error) {
				// Never leave a previous model's instructions active after a failure.
				delete sections[MODEL_CALIBRATE_SECTION];

				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					lastReportedError = undefined;
					return;
				}

				reportError(ctx, `Failed to load ${filePath}: ${formatError(error)}`);
			}
		});
	};
}
