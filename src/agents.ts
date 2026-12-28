import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type {
  AgentDefinition,
  AgentRegistry,
  AgentSource,
  ConfigSnapshot,
} from "./types.ts";

export interface DiscoverAgentsOptions {
  projectTrusted?: boolean;
  /** 在隔离的发现测试中覆盖随包定义。 */
  builtInAgentsDir?: string;
}

type AgentFrontmatter = {
  name?: unknown;
  description?: unknown;
  tools?: unknown;
  model?: unknown;
  thinking?: unknown;
  thinkingLevel?: unknown;
};

const IGNORED_DIRECTIVES = ["model", "thinking", "thinkingLevel"] as const;
const DEFAULT_BUILT_IN_AGENTS_DIR = fileURLToPath(
  new URL("../resources/agents/", import.meta.url),
);

function parseTools(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const raw = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new Error("tools must be a comma-separated string or a string array");
  }
  return raw.map((tool) => (tool as string).trim()).filter(Boolean);
}

function loadAgentFile(filePath: string, source: AgentSource): AgentDefinition {
  const content = fs.readFileSync(filePath, "utf8");
  const { frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content);
  if (
    typeof frontmatter.name !== "string" ||
    frontmatter.name.trim().length === 0
  ) {
    throw new Error(
      "frontmatter name is required and must be a non-empty string",
    );
  }
  if (
    typeof frontmatter.description !== "string" ||
    frontmatter.description.trim().length === 0
  ) {
    throw new Error(
      "frontmatter description is required and must be a non-empty string",
    );
  }
  if (body.trim().length === 0) {
    throw new Error("the agent system prompt body is required");
  }

  const tools = parseTools(frontmatter.tools);
  return {
    name: frontmatter.name.trim(),
    description: frontmatter.description.trim(),
    ...(tools !== undefined ? { tools } : {}),
    systemPrompt: body.trim(),
    source,
    filePath,
    ignoredDirectives: IGNORED_DIRECTIVES.filter((key) =>
      Object.prototype.hasOwnProperty.call(frontmatter, key),
    ),
  };
}

function loadAgentsFromDir(
  dir: string,
  source: AgentSource,
  diagnostics: string[],
): AgentDefinition[] {
  if (!fs.existsSync(dir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    diagnostics.push(
      `Cannot read ${source} agent directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }

  const agents: AgentDefinition[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (
      !entry.name.endsWith(".md") ||
      (!entry.isFile() && !entry.isSymbolicLink())
    )
      continue;
    const filePath = path.join(dir, entry.name);
    try {
      const agent = loadAgentFile(filePath, source);
      agents.push(agent);
      if (agent.ignoredDirectives.length > 0) {
        diagnostics.push(
          `${filePath}: ${agent.ignoredDirectives.join(", ")} are ignored; model and thinking come from the Agent tool arguments`,
        );
      }
    } catch (error) {
      diagnostics.push(
        `Skipping invalid ${source} agent ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return agents;
}

function projectOverrideKeepsToolsContained(
  previous: AgentDefinition,
  next: AgentDefinition,
): boolean {
  // 两个继承定义使用相同的子级默认值，不会相互扩权。
  if (previous.tools === undefined && next.tools === undefined) return true;
  // 父级的活动工具未必等于子级的 defaultTools。没有可靠的子级默认值快照时，
  // 非对称覆盖会被拒绝。
  if (previous.tools === undefined || next.tools === undefined) return false;
  const allowed = new Set(previous.tools);
  return next.tools.every((tool) => allowed.has(tool));
}

export function discoverAgents(
  config: ConfigSnapshot,
  options: DiscoverAgentsOptions = {},
): AgentRegistry {
  const diagnostics: string[] = [];
  const agents = new Map<string, AgentDefinition>();
  const scope = config.execution.agentScope;
  const layers: Array<{ dir: string; source: AgentSource }> = [
    {
      dir: options.builtInAgentsDir ?? DEFAULT_BUILT_IN_AGENTS_DIR,
      source: "built-in",
    },
  ];

  if (scope === "user" || scope === "both") {
    layers.push({ dir: config.paths.userAgentsDir, source: "user" });
  }
  if (
    (scope === "project" || scope === "both") &&
    options.projectTrusted === true
  ) {
    layers.push({ dir: config.paths.projectAgentsDir, source: "project" });
  }

  for (const layer of layers) {
    for (const agent of loadAgentsFromDir(
      layer.dir,
      layer.source,
      diagnostics,
    )) {
      const previous = agents.get(agent.name);
      if (
        agent.source === "project" &&
        previous &&
        previous.source !== "project" &&
        !projectOverrideKeepsToolsContained(previous, agent)
      ) {
        diagnostics.push(
          `${agent.filePath}: refusing project agent "${agent.name}" because it expands the tools granted by ${previous.filePath}`,
        );
        continue;
      }
      if (previous) {
        diagnostics.push(
          `${agent.filePath}: ${agent.source} agent "${agent.name}" overrides ${previous.source} definition ${previous.filePath}`,
        );
      }
      agents.set(agent.name, agent);
    }
  }

  return { agents, diagnostics };
}
