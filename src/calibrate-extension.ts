import { join } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createModelCalibrateExtension } from "./model-calibrate.ts";

export default function calibrateExtension(pi: ExtensionAPI): void {
  createModelCalibrateExtension(
    join(getAgentDir(), "sharp-agents", "calibrate"),
  )(pi);
}
