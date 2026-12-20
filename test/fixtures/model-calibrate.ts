import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Minimal local fixture for the public pi-model-calibrate section contract. */
export default function modelCalibrateFixture(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		const modelId = event.systemPromptOptions.model?.id;
		if (!modelId) {
			delete event.systemPromptOptions.sections.model_calibrate;
			return;
		}
		const filePath = path.join(getAgentDir(), "model-calibrate", `${modelId}.md`);
		let calibration = "";
		try {
			calibration = fs.readFileSync(filePath, "utf8").trim();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (calibration) event.systemPromptOptions.sections.model_calibrate = calibration;
		else delete event.systemPromptOptions.sections.model_calibrate;
	});
}
