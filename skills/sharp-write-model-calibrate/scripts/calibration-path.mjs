#!/usr/bin/env node

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const USAGE =
  "Usage: node calibration-path.mjs --model-id <id> [--agent-dir <directory>]";
const WINDOWS_RESERVED_NAME =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function percentEncodeAscii(character) {
  return `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
}

function encodeModelId(modelId) {
  const isWindowsReserved = WINDOWS_RESERVED_NAME.test(modelId);
  return Array.from(modelId, (character, index) => {
    if ((isWindowsReserved && index === 0) || /^[A-Z*]$/.test(character)) {
      return percentEncodeAscii(character);
    }
    return encodeURIComponent(character);
  }).join("");
}

function getCalibrationFileName(modelId) {
  return `${encodeModelId(modelId)}.toml`;
}

function expandAgentDir(input) {
  if (input === "~") return homedir();
  if (
    input.startsWith("~/") ||
    (process.platform === "win32" && input.startsWith("~\\"))
  ) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

function fail(message) {
  console.error(`calibration-path: ${message}`);
  console.error(USAGE);
  process.exit(1);
}

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "model-id": { type: "string" },
      "agent-dir": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
    strict: true,
  }));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const modelId = values["model-id"];
if (!modelId) {
  fail("--model-id is required and must not be empty");
}

const configuredAgentDir =
  values["agent-dir"] ??
  process.env.PI_CODING_AGENT_DIR ??
  join(homedir(), ".pi", "agent");
const agentDir = expandAgentDir(configuredAgentDir);

console.log(
  resolve(
    agentDir,
    "sharp-agents",
    "calibrate",
    getCalibrationFileName(modelId),
  ),
);
