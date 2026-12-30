import { createRequire } from "node:module";
import path from "node:path";
import { readConfig } from "./config.js";
function installationCandidates() {
  const candidates = [];
  const push = (value) => {
    if (typeof value === "string" && value !== "" && !candidates.includes(value)) candidates.push(value);
  };
  push(process.env.DSH_INSTALL_DIR);
  const nodeExecutable = process.env.DSH_NODE_EXECUTABLE;
  if (typeof nodeExecutable === "string" && nodeExecutable !== "") {
    push(path.join(path.dirname(nodeExecutable), "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  }
  const execPath = typeof process.execPath === "string" ? process.execPath : void 0;
  if (execPath !== void 0) {
    push(path.join(path.dirname(execPath), "resources", "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  }
  const resourcesPath = process.resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath !== "") {
    push(path.join(resourcesPath, "app.asar", "dsh", "node_modules", "@deepseek-ai", "dsh"));
  }
  return candidates;
}
function loadSchemastery() {
  const require2 = createRequire(import.meta.url);
  try {
    return require2("@deepseek-ai/schemastery");
  } catch {
  }
  for (const installDir of installationCandidates()) {
    let packageJsonPath;
    try {
      packageJsonPath = require2.resolve("@deepseek-ai/schemastery/package.json", { paths: [installDir] });
    } catch {
      continue;
    }
    try {
      const packageDir = packageJsonPath.slice(0, packageJsonPath.lastIndexOf("package.json"));
      const entry = require2.resolve("@deepseek-ai/schemastery", { paths: [packageDir] });
      return require2(entry);
    } catch {
    }
  }
  return void 0;
}
function createConfigSchema(z2) {
  const live = (field, description) => field.volatile().description(description);
  return z2.object({
    enabled: live(
      z2.boolean().default(false),
      "Global default switch. Off by default; use /filter in a session or workspace to opt in."
    ),
    exampleRule: live(
      z2.boolean().default(false),
      "Enable the single synthetic placeholder rule (EXAMPLE_SECRET_ followed by alphanumerics)."
    ),
    caseSensitive: live(
      z2.boolean().default(true),
      "Match literal sensitive words case-sensitively. On by default."
    ),
    sensitiveWords: live(
      z2.array(z2.string()).default([]),
      "Literal sensitive words. Applied to every content field."
    ),
    rules: live(
      z2.array(z2.any()).default([]),
      "Custom regex rules: objects with id, enabled, pattern and optional name, flags, group, priority, exclude."
    ),
    discoveryEnabled: live(
      z2.boolean().default(true),
      "When an extraction model is available and a model request triggers a content-safety refusal, send the redacted request to that model and add the keywords it returns to sensitiveWords. Disable to turn discovery off."
    ),
    discoveryProvider: live(
      z2.string().default(""),
      "Provider route used for the keyword-extraction model call (for example xai or a custom provider route). Leave empty to auto-detect an xAI/Grok route."
    ),
    discoveryModel: live(
      z2.string().default(""),
      "Model used for the keyword-extraction call. Leave empty to auto-select: the refused request model when the same provider handled it, otherwise a grok model or the first available model of the provider."
    ),
    discoveryErrorKeywords: live(
      z2.array(z2.string()).default([]),
      "Extra keywords that mark a model error as a content-safety refusal and trigger discovery. Matched as case-insensitive substrings against the error message and code, in addition to the built-in refusal patterns."
    ),
    discoverySystemPrompt: live(
      z2.string().default(""),
      "Optional custom system prompt for the keyword-extraction call. Empty uses the built-in review instructions. Custom text replaces the built-in system prompt verbatim; keep the placeholder-ID and JSON output rules if you customize it."
    ),
    discoveredWords: live(
      z2.array(z2.string()).default([]),
      "Sensitive words discovered by the keyword-extraction review flow, recorded separately for later human review."
    ),
    persist: z2.boolean().default(true).description("Persist token mappings and session/workspace overrides. Changing this restarts the plugin."),
    vaultPath: z2.string().default("").description("Vault file path. Empty uses the profile data directory. Changing this restarts the plugin."),
    statePath: z2.string().default("").description("Toggle state file path. Empty uses the profile data directory. Changing this restarts the plugin."),
    registerCommand: z2.boolean().default(true).description("Register the /filter command. Changing this restarts the plugin."),
    addGuidance: z2.boolean().default(true).description("Add the opaque-ID guidance section to the system prompt. Changing this restarts the plugin."),
    guidanceText: live(
      z2.string().default(""),
      "Optional custom replacement for the built-in system-prompt guidance text. Empty uses the built-in text."
    )
  }).default({});
}
const fallbackConfig = {
  "~standard": {
    version: 1,
    vendor: "dsh-filterer",
    validate(value) {
      try {
        return { value: readConfig(value) };
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] };
      }
    }
  }
};
const loaded = loadSchemastery();
const z = typeof loaded === "function" ? loaded : void 0;
const Config = typeof z === "function" ? createConfigSchema(z) : fallbackConfig;
export {
  Config
};
//# sourceMappingURL=config-schema.js.map
