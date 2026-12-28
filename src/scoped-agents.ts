import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  getSettingsListTheme,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  SettingsList,
  Text,
  type SettingItem,
} from "@earendil-works/pi-tui";
import { parse, stringify } from "smol-toml";
import type {
  AgentDefinition,
  AgentRegistry,
  ConfigSnapshot,
} from "./types.ts";

const SAVE_ACTION = "__sharp_agents_save__";

export interface ScopedAgentsCommandResult {
  status: "saved" | "cancelled" | "unavailable" | "error";
  enabled?: string[];
  error?: string;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function normalizeEnabled(value: unknown, filePath: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(
      `${filePath}: scoped_agents.enabled must be an array of non-empty strings`,
    );
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(
        `${filePath}: scoped_agents.enabled must contain only non-empty strings`,
      );
    }
    const name = item.trim();
    if (!seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }
  return result;
}

function readUserConfig(userConfigPath: string): Record<string, unknown> {
  try {
    return parse(fs.readFileSync(userConfigPath, "utf8"), {
      unsafeKeyBehaviour: "throw",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function readSavedEnabled(userConfigPath: string): string[] | undefined {
  const config = readUserConfig(userConfigPath);
  if (!Object.prototype.hasOwnProperty.call(config, "scoped_agents"))
    return undefined;
  if (!isTable(config.scoped_agents)) {
    throw new Error(`${userConfigPath}: scoped_agents must be a table`);
  }
  if (!Object.prototype.hasOwnProperty.call(config.scoped_agents, "enabled"))
    return undefined;
  return normalizeEnabled(config.scoped_agents.enabled, userConfigPath);
}

export function saveScopedAgents(
  userConfigPath: string,
  enabled: string[] | undefined,
): void {
  const config = readUserConfig(userConfigPath);
  const normalized =
    enabled === undefined
      ? undefined
      : normalizeEnabled(enabled, userConfigPath);
  if (
    normalized !== undefined ||
    Object.prototype.hasOwnProperty.call(config, "scoped_agents")
  ) {
    if (config.scoped_agents === undefined) config.scoped_agents = {};
    if (!isTable(config.scoped_agents)) {
      throw new Error(`${userConfigPath}: scoped_agents must be a table`);
    }
    if (normalized === undefined) delete config.scoped_agents.enabled;
    else config.scoped_agents.enabled = normalized;
  }

  const serialized = stringify(config);
  const directory = path.dirname(userConfigPath);
  fs.mkdirSync(directory, { recursive: true });
  let mode = 0o600;
  try {
    mode = fs.statSync(userConfigPath).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const temporaryPath = path.join(
    directory,
    `.${path.basename(userConfigPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporaryPath, "wx", mode);
    fs.writeFileSync(descriptor, serialized, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, userConfigPath);
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // 保留原有的写入错误。
      }
    }
    try {
      fs.unlinkSync(temporaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // 留下过期的临时文件，也好过掩盖原始结果。
      }
    }
  }
}

class ScopedAgentsSelector extends Container {
  private readonly settingsList: SettingsList;

  constructor(
    agents: AgentDefinition[],
    draft: Set<string>,
    onSave: () => void,
    onCancel: () => void,
  ) {
    super();
    const items: SettingItem[] = agents.map((agent) => ({
      id: agent.name,
      label: `${agent.name} (${agent.source})`,
      description: agent.description,
      currentValue: draft.has(agent.name) ? "enabled" : "disabled",
      values: ["enabled", "disabled"],
    }));
    items.push({
      id: SAVE_ACTION,
      label: "Save and close",
      description:
        "Write the user-level config; the running session changes only after /reload",
      currentValue: "Save",
      values: ["Save"],
    });
    this.settingsList = new SettingsList(
      items,
      Math.min(items.length, 12),
      getSettingsListTheme(),
      (id, value) => {
        if (id === SAVE_ACTION) {
          onSave();
          return;
        }
        if (value === "enabled") draft.add(id);
        else draft.delete(id);
      },
      onCancel,
      { enableSearch: true },
    );
    this.addChild(
      new Text(
        "Scoped agents — Enter/Space to toggle, Save to persist, Esc to cancel",
      ),
    );
    this.addChild(this.settingsList);
  }

  handleInput(data: string): void {
    this.settingsList.handleInput(data);
  }
}

function mergeSelection(
  savedEnabled: string[] | undefined,
  selected: Set<string>,
  agents: AgentDefinition[],
  initialSelected: ReadonlySet<string>,
): string[] | undefined {
  const knownNames = new Set(agents.map((agent) => agent.name));
  const knownSelected = new Set(
    [...selected].filter((name) => knownNames.has(name)),
  );
  const initialKnown = new Set(
    [...initialSelected].filter((name) => knownNames.has(name)),
  );
  const unchanged =
    knownSelected.size === initialKnown.size &&
    [...knownSelected].every((name) => initialKnown.has(name));

  if (savedEnabled !== undefined && unchanged) return [...savedEnabled];
  if (savedEnabled === undefined) {
    return knownSelected.size === agents.length
      ? undefined
      : agents
          .filter((agent) => knownSelected.has(agent.name))
          .map((agent) => agent.name);
  }
  if (knownSelected.size === 0) return [];

  const merged = savedEnabled.filter(
    (name) => !knownNames.has(name) || knownSelected.has(name),
  );
  const mergedSet = new Set(merged);
  for (const agent of agents) {
    if (knownSelected.has(agent.name) && !mergedSet.has(agent.name)) {
      merged.push(agent.name);
      mergedSet.add(agent.name);
    }
  }
  if (
    knownSelected.size === agents.length &&
    merged.length === knownSelected.size
  )
    return undefined;
  return merged;
}

export async function runScopedAgentsCommand(
  ctx: ExtensionContext,
  currentConfig: ConfigSnapshot,
  registry: AgentRegistry,
): Promise<ScopedAgentsCommandResult> {
  if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function") {
    const message = `Scoped agents require the interactive TUI; no changes were made. Edit ${currentConfig.paths.userConfig} manually.`;
    ctx.ui.notify(message, "warning");
    return { status: "unavailable" };
  }

  const agents = [...registry.agents.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (agents.length === 0) {
    ctx.ui.notify(
      "No agents were discovered; scoped_agents was not changed.",
      "warning",
    );
    return { status: "cancelled" };
  }

  let savedEnabled: string[] | undefined;
  try {
    savedEnabled = readSavedEnabled(currentConfig.paths.userConfig);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Cannot open scoped agents: ${message}`, "error");
    return { status: "error", error: message };
  }

  const initiallyEnabled =
    savedEnabled === undefined
      ? new Set(agents.map((agent) => agent.name))
      : new Set(savedEnabled);
  const draft = new Set(
    agents
      .filter((agent) => initiallyEnabled.has(agent.name))
      .map((agent) => agent.name),
  );
  let selected: string[] | undefined;
  try {
    selected = await ctx.ui.custom<string[] | undefined>(
      (_tui, _theme, _keybindings, done) =>
        new ScopedAgentsSelector(
          agents,
          draft,
          () =>
            done(
              agents
                .filter((agent) => draft.has(agent.name))
                .map((agent) => agent.name),
            ),
          () => done(undefined),
        ),
      {
        overlay: true,
        blocked: { kind: "question", message: "Select enabled agents" },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Scoped agents dialog failed: ${message}`, "error");
    return { status: "error", error: message };
  }
  if (selected === undefined) return { status: "cancelled" };

  const knownNames = new Set(agents.map((agent) => agent.name));
  const initialKnownSelected = new Set(
    agents
      .filter((agent) => initiallyEnabled.has(agent.name))
      .map((agent) => agent.name),
  );
  const enabled = mergeSelection(
    savedEnabled,
    new Set(selected.filter((name) => knownNames.has(name))),
    agents,
    initialKnownSelected,
  );
  try {
    saveScopedAgents(currentConfig.paths.userConfig, enabled);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Cannot save scoped agents: ${message}`, "error");
    return { status: "error", error: message };
  }

  ctx.ui.notify(
    "Scoped agents saved. Run /reload to apply the new list to this session.",
    "info",
  );
  return enabled === undefined
    ? { status: "saved" }
    : { status: "saved", enabled };
}
