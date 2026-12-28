import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { parse } from "smol-toml";
import { loadConfiguration } from "../src/config.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function normalizeRel(value: string): string {
  return toPosix(value).replace(/^\.\//, "").replace(/\/+$/, "");
}

function isCoveredByFiles(rel: string, files: string[]): boolean {
  const normalizedRel = normalizeRel(rel);
  return files.some((entry) => {
    const normalizedEntry = normalizeRel(entry);
    return (
      normalizedRel === normalizedEntry ||
      normalizedRel.startsWith(`${normalizedEntry}/`)
    );
  });
}

function listFilesRecursive(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files.sort();
}

function readPackageManifest(): {
  files: string[];
  pi: { extensions: string[]; skills: string[] };
} {
  return JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
}

function makeTempDir(
  t: { after: (fn: () => void) => void },
  prefix: string,
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("package.json pi entries and files cover every runtime and packaged resource", () => {
  const manifest = readPackageManifest();
  assert.ok(manifest.pi.extensions.includes("./src/index.ts"));
  assert.equal(
    fs.statSync(path.resolve(repoRoot, "./src/index.ts")).isFile(),
    true,
  );
  assert.ok(manifest.pi.skills.includes("./skills"));
  assert.equal(
    fs.statSync(path.resolve(repoRoot, "./skills")).isDirectory(),
    true,
  );

  for (const entry of manifest.files) {
    assert.equal(
      fs.existsSync(path.resolve(repoRoot, entry)),
      true,
      `files entry does not exist: ${entry}`,
    );
  }

  const requiredFiles: string[] = [];
  for (const directoryName of ["src", "resources", "skills", "examples"]) {
    const directory = path.join(repoRoot, directoryName);
    assert.equal(
      fs.existsSync(directory),
      true,
      `Missing package directory: ${directoryName}`,
    );
    const files = listFilesRecursive(directory);
    assert.ok(files.length > 0, `Package directory is empty: ${directoryName}`);
    for (const file of files)
      requiredFiles.push(toPosix(path.relative(repoRoot, file)));
  }
  for (const topLevelFile of ["README.md", "LICENSE"]) {
    if (fs.existsSync(path.join(repoRoot, topLevelFile)))
      requiredFiles.push(topLevelFile);
  }
  assert.ok(requiredFiles.length > 0, "Expected non-empty packaged file set");
  for (const rel of requiredFiles) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, rel)),
      true,
      `Packaged file does not exist: ${rel}`,
    );
    assert.equal(
      isCoveredByFiles(rel, manifest.files),
      true,
      `${rel} is not covered by package.json files`,
    );
  }
});

test("new URL runtime resource literals resolve inside the package files set", () => {
  const manifest = readPackageManifest();
  const urlLiteralPattern =
    /new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g;
  const sourceFiles = listFilesRecursive(path.join(repoRoot, "src")).filter(
    (file) => file.endsWith(".ts"),
  );
  let referenceCount = 0;

  for (const sourceFile of sourceFiles) {
    const content = fs.readFileSync(sourceFile, "utf8");
    for (const match of content.matchAll(urlLiteralPattern)) {
      referenceCount++;
      const targetPath = fileURLToPath(
        new URL(match[1]!, pathToFileURL(sourceFile).href),
      );
      const relativeTarget = path.relative(repoRoot, targetPath);
      assert.ok(
        relativeTarget !== "" &&
          !relativeTarget.startsWith("..") &&
          !path.isAbsolute(relativeTarget),
        `Resource ${targetPath} escapes repository root`,
      );
      assert.equal(
        fs.existsSync(targetPath),
        true,
        `Referenced resource does not exist: ${targetPath}`,
      );
      if (fs.statSync(targetPath).isDirectory()) {
        const files = listFilesRecursive(targetPath);
        assert.ok(
          files.length > 0,
          `Referenced resource directory is empty: ${targetPath}`,
        );
        for (const file of files) {
          const relFile = toPosix(path.relative(repoRoot, file));
          assert.equal(
            isCoveredByFiles(relFile, manifest.files),
            true,
            `${relFile} is not packaged`,
          );
        }
      } else {
        const relTarget = toPosix(relativeTarget);
        assert.equal(
          isCoveredByFiles(relTarget, manifest.files),
          true,
          `${relTarget} is not packaged`,
        );
      }
    }
  }
  assert.ok(
    referenceCount > 0,
    "Expected at least one new URL(..., import.meta.url) resource reference",
  );
});

interface RawPoolEntry {
  model: string;
  thinking: string;
  level: string;
  label: string;
  modalities: string[];
}

test("example TOML files load completely and derive model tags", (t) => {
  const root = makeTempDir(t, "sharp-agents-examples-");
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  const configDir = path.join(agentDir, "sharp-agents");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  for (const name of ["config.toml", "model_pool.toml", "model-tag.toml"]) {
    fs.copyFileSync(
      path.join(repoRoot, "examples", name),
      path.join(configDir, name),
    );
  }

  const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: false });
  assert.equal(loaded.error, undefined);
  assert.ok(loaded.snapshot);

  const rawConfig = parse(
    fs.readFileSync(path.join(configDir, "config.toml"), "utf8"),
    { unsafeKeyBehaviour: "throw" },
  ) as unknown as {
    execution: Record<string, unknown>;
    model_pool: { excluded_models: string[]; excluded_prefixes: string[] };
  };
  assert.deepEqual(loaded.snapshot.execution, {
    maxTasksPerCall: rawConfig.execution.max_tasks_per_call,
    maxConcurrency: rawConfig.execution.max_concurrency,
    taskTimeoutSec: rawConfig.execution.task_timeout_sec,
    agentScope: rawConfig.execution.agent_scope,
    confirmProjectAgents: rawConfig.execution.confirm_project_agents,
  });
  assert.deepEqual(loaded.snapshot.modelPoolExclusions, {
    excludedModels: rawConfig.model_pool.excluded_models,
    excludedPrefixes: rawConfig.model_pool.excluded_prefixes,
  });

  const rawPool = parse(
    fs.readFileSync(path.join(configDir, "model_pool.toml"), "utf8"),
    { unsafeKeyBehaviour: "throw" },
  ) as unknown as {
    models: Record<string, RawPoolEntry>;
  };
  const rawTags = parse(
    fs.readFileSync(path.join(configDir, "model-tag.toml"), "utf8"),
    { unsafeKeyBehaviour: "throw" },
  ) as unknown as {
    models?: Record<string, { tags?: string[] }>;
  };
  const expectedKeys = Object.keys(rawPool.models).sort();
  assert.deepEqual(Object.keys(loaded.modelPoolEntries).sort(), expectedKeys);
  assert.ok(expectedKeys.length > 0);
  for (const [key, rawEntry] of Object.entries(rawPool.models)) {
    const expectedTags = rawTags.models?.[rawEntry.model]?.tags ?? [];
    assert.deepEqual(
      loaded.modelPoolEntries[key],
      {
        model: rawEntry.model,
        thinking: rawEntry.thinking,
        level: rawEntry.level,
        label: rawEntry.label,
        tags: expectedTags,
        modalities: rawEntry.modalities,
      },
      key,
    );
  }
  assert.deepEqual(loaded.modelPoolEntries["k3.1-pro-high"]?.tags, [
    "图片识别",
  ]);
  assert.deepEqual(loaded.modelPoolEntries["small-model-low"]?.tags, []);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(loaded.modelPoolEntries).map(([key, entry]) => [
        key,
        entry.level,
      ]),
    ),
    { "k3.1-pro-high": "M2", "k3.1-pro-low": "M1", "small-model-low": "M0" },
  );
  assert.notEqual(
    loaded.modelPoolEntries["k3.1-pro-low"]?.level,
    loaded.modelPoolEntries["k3.1-pro-high"]?.level,
  );
});

test("example subagent relative and home extensions resolve from config directory and homedir", (t) => {
  const root = makeTempDir(t, "sharp-agents-ext-example-");
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  const configDir = path.join(agentDir, "sharp-agents");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  const baseSource = fs.readFileSync(
    path.join(repoRoot, "examples", "config.toml"),
    "utf8",
  );
  const urlExtensionPath = path.join(configDir, "extensions", "url-ext.ts");
  const urlExtensionHref = pathToFileURL(urlExtensionPath).href;
  const variantSource = baseSource.replace(
    "extensions = []",
    `extensions = ["./extensions/local.ts", "~/extensions/home.ts", ${JSON.stringify(urlExtensionHref)}]`,
  );
  assert.notEqual(variantSource, baseSource);
  fs.writeFileSync(path.join(configDir, "config.toml"), variantSource);

  const loaded = loadConfiguration(cwd, { agentDir, projectTrusted: false });
  assert.equal(loaded.error, undefined);
  assert.ok(loaded.snapshot);
  assert.deepEqual(loaded.snapshot.subagentExtensions, [
    path.resolve(configDir, "extensions/local.ts"),
    path.resolve(os.homedir(), "extensions/home.ts"),
    urlExtensionPath,
  ]);
});

test("model_pool exclusions live in config.toml and retired model-excluded.toml files are ignored", (t) => {
  const root = makeTempDir(t, "sharp-agents-excluded-");
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "workspace");
  const configDir = path.join(agentDir, "sharp-agents");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  assert.equal(
    fs.existsSync(path.join(repoRoot, "examples", "model-excluded.toml")),
    false,
  );
  const exampleConfigSource = fs.readFileSync(
    path.join(repoRoot, "examples", "config.toml"),
    "utf8",
  );
  const rawExampleConfig = parse(exampleConfigSource, {
    unsafeKeyBehaviour: "throw",
  }) as unknown as {
    model_pool?: Record<string, unknown>;
  };
  assert.deepEqual(
    { ...rawExampleConfig.model_pool },
    { excluded_models: [], excluded_prefixes: [] },
  );

  fs.copyFileSync(
    path.join(repoRoot, "examples", "model_pool.toml"),
    path.join(configDir, "model_pool.toml"),
  );
  fs.writeFileSync(path.join(configDir, "config.toml"), exampleConfigSource);
  const baseline = loadConfiguration(cwd, { agentDir, projectTrusted: false });
  assert.equal(baseline.error, undefined);
  assert.ok(Object.keys(baseline.modelPoolEntries).length > 0);

  fs.writeFileSync(
    path.join(configDir, "config.toml"),
    '[model_pool]\nexcluded_models = ["kimi-coding/k3.1-pro", "provider-a/small-model"]\nexcluded_prefixes = ["kimi-coding/", "provider-a/"]\n',
  );
  const withExcluded = loadConfiguration(cwd, {
    agentDir,
    projectTrusted: false,
  });
  assert.equal(withExcluded.error, undefined);
  assert.deepEqual(withExcluded.modelPoolEntries, baseline.modelPoolEntries);
  assert.deepEqual(withExcluded.snapshot?.modelPoolExclusions, {
    excludedModels: ["kimi-coding/k3.1-pro", "provider-a/small-model"],
    excludedPrefixes: ["kimi-coding/", "provider-a/"],
  });
  assert.deepEqual(
    {
      ...withExcluded.snapshot,
      modelPoolExclusions: baseline.snapshot?.modelPoolExclusions,
    },
    baseline.snapshot,
  );

  fs.writeFileSync(
    path.join(configDir, "config.toml"),
    '[model_pool]\nexcluded_models = "not-an-array"\n',
  );
  const invalidExclusions = loadConfiguration(cwd, {
    agentDir,
    projectTrusted: false,
  });
  assert.equal(invalidExclusions.snapshot, undefined);
  assert.ok(invalidExclusions.error);
  assert.match(
    invalidExclusions.error,
    /model_pool\.excluded_models 必须是由非空、已去除首尾空白的字符串组成的数组/,
  );

  fs.writeFileSync(path.join(configDir, "config.toml"), exampleConfigSource);
  for (const invalidSource of [
    'excluded_models = ["unterminated',
    "\u0000\ufffd not valid toml = [[[",
  ]) {
    fs.writeFileSync(
      path.join(configDir, "model-excluded.toml"),
      invalidSource,
    );
    const withResidualFile = loadConfiguration(cwd, {
      agentDir,
      projectTrusted: false,
    });
    assert.equal(withResidualFile.error, undefined, invalidSource);
    assert.deepEqual(
      withResidualFile.modelPoolEntries,
      baseline.modelPoolEntries,
    );
    assert.deepEqual(withResidualFile.snapshot, baseline.snapshot);
  }
});
