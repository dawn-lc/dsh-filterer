import os from "node:os";
import path from "node:path";
import { isPlainObject } from "./util.js";
const PLUGIN_NAME = "dsh-filterer";
const CONFIG_KEYS = [
  "enabled",
  "exampleRule",
  "caseSensitive",
  "sensitiveWords",
  "rules",
  "discoveryEnabled",
  "discoveryProvider",
  "discoveryModel",
  "discoveryErrorKeywords",
  "discoverySystemPrompt",
  "discoveredWords",
  "persist",
  "vaultPath",
  "statePath",
  "registerCommand",
  "addGuidance",
  "guidanceText"
];
function fail(message) {
  throw new Error(`${PLUGIN_NAME}: ${message}`);
}
function readBoolean(raw, key, fallback) {
  if (raw[key] === void 0) return fallback;
  if (typeof raw[key] !== "boolean") fail(`${key} must be a boolean`);
  return raw[key];
}
function normalizeWords(value, field = "sensitiveWords") {
  if (value === void 0) return [];
  const words = typeof value === "string" ? [value] : value;
  if (!Array.isArray(words)) fail(`${field} must be an array of strings`);
  const seen = /* @__PURE__ */ new Set();
  for (const word of words) {
    if (typeof word !== "string" || word.length === 0) {
      fail(`${field} must contain non-empty strings`);
    }
    seen.add(word);
  }
  return [...seen];
}
function normalizeExclude(value, index) {
  if (value === void 0) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list)) fail(`rules[${index}].exclude must be a string or an array of non-empty strings`);
  for (const item of list) {
    if (typeof item !== "string" || item.length === 0) {
      fail(`rules[${index}].exclude must be a string or an array of non-empty strings`);
    }
  }
  return [...list];
}
function normalizeRule(rule, index) {
  if (!isPlainObject(rule)) fail(`rules[${index}] must be an object`);
  if (typeof rule.pattern !== "string" || rule.pattern.length === 0) {
    fail(`rules[${index}].pattern must be a non-empty string`);
  }
  const id = rule.id === void 0 ? `rule-${index + 1}` : rule.id;
  if (typeof id !== "string" || id.length === 0) fail(`rules[${index}].id must be a non-empty string`);
  if (rule.enabled !== void 0 && typeof rule.enabled !== "boolean") {
    fail(`rules[${index}].enabled must be a boolean`);
  }
  const name = rule.name === void 0 ? `custom-${index + 1}` : rule.name;
  if (typeof name !== "string" || name.length === 0) fail(`rules[${index}].name must be a non-empty string`);
  const flags = rule.flags === void 0 ? "" : rule.flags;
  if (typeof flags !== "string") fail(`rules[${index}].flags must be a string`);
  const group = rule.group === void 0 ? 0 : rule.group;
  if (typeof group !== "number" || !Number.isInteger(group) || group < 0) {
    fail(`rules[${index}].group must be a non-negative integer`);
  }
  const priority = rule.priority === void 0 ? 80 : rule.priority;
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    fail(`rules[${index}].priority must be a finite number`);
  }
  return {
    id,
    enabled: rule.enabled !== false,
    name,
    pattern: rule.pattern,
    flags,
    group,
    priority,
    exclude: normalizeExclude(rule.exclude, index)
  };
}
function normalizeRules(value) {
  if (value === void 0) return [];
  if (!Array.isArray(value)) fail("rules must be an array");
  const rules = value.map((rule, index) => normalizeRule(rule, index));
  const seen = /* @__PURE__ */ new Set();
  for (const rule of rules) {
    if (seen.has(rule.id)) fail(`rules must have unique ids (duplicate: ${rule.id})`);
    seen.add(rule.id);
  }
  return rules;
}
function normalizeVaultPath(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  if (typeof value !== "string") fail("vaultPath must be a string");
  return value;
}
function normalizeStatePath(value) {
  if (value === void 0 || value === null || value === "") return void 0;
  if (typeof value !== "string") fail("statePath must be a string");
  return value;
}
function normalizeGuidanceText(value) {
  if (value === void 0) return "";
  if (typeof value !== "string") fail("guidanceText must be a string");
  return value.trim();
}
function normalizeDiscoveryText(value, field) {
  if (value === void 0 || value === null) return "";
  if (typeof value !== "string") fail(`${field} must be a string`);
  return value.trim();
}
function normalizeDiscoveryErrorKeywords(value) {
  if (value === void 0) return [];
  const words = typeof value === "string" ? [value] : value;
  if (!Array.isArray(words)) fail("discoveryErrorKeywords must be an array of strings");
  const seen = /* @__PURE__ */ new Set();
  for (const word of words) {
    if (typeof word !== "string" || word.length === 0) {
      fail("discoveryErrorKeywords must contain non-empty strings");
    }
    const keyword = word.trim();
    if (keyword.length > 0) seen.add(keyword);
  }
  return [...seen];
}
function normalizeDiscoverySystemPrompt(value) {
  if (value === void 0) return "";
  if (typeof value !== "string") fail("discoverySystemPrompt must be a string");
  return value.trim();
}
function normalizeConfig(raw) {
  const input = raw === void 0 ? {} : isPlainObject(raw) ? raw : fail("config must be an object");
  return {
    // The transport proxy is profile-wide. Default to off so installing or
    // loading it in a shared profile cannot affect other agents until a
    // session/workspace explicitly opts in (or the config enables it globally).
    enabled: readBoolean(input, "enabled", false),
    // No built-in detection policy is active by default. `exampleRule: true`
    // enables the single synthetic placeholder rule shipped as a template.
    exampleRule: readBoolean(input, "exampleRule", false),
    caseSensitive: readBoolean(input, "caseSensitive", true),
    sensitiveWords: normalizeWords(input.sensitiveWords),
    rules: normalizeRules(input.rules),
    // Discovery is an opt-out feature: once an eligible extraction model is
    // available (auto-detected xAI/Grok by default, or the configured
    // provider), refusals are reviewed automatically. It only ever sends the
    // already-redacted request view to that model.
    discoveryEnabled: readBoolean(input, "discoveryEnabled", true),
    discoveryProvider: normalizeDiscoveryText(input.discoveryProvider, "discoveryProvider"),
    discoveryModel: normalizeDiscoveryText(input.discoveryModel, "discoveryModel"),
    discoveryErrorKeywords: normalizeDiscoveryErrorKeywords(input.discoveryErrorKeywords),
    discoverySystemPrompt: normalizeDiscoverySystemPrompt(input.discoverySystemPrompt),
    discoveredWords: normalizeWords(input.discoveredWords, "discoveredWords"),
    persist: readBoolean(input, "persist", true),
    vaultPath: normalizeVaultPath(input.vaultPath),
    statePath: normalizeStatePath(input.statePath),
    registerCommand: readBoolean(input, "registerCommand", true),
    addGuidance: readBoolean(input, "addGuidance", true),
    guidanceText: normalizeGuidanceText(input.guidanceText)
  };
}
function unwrapConfigValue(value) {
  if (value !== null && typeof value === "object" && typeof value.get === "function") {
    try {
      return value.get();
    } catch {
      return void 0;
    }
  }
  return value;
}
function readConfig(raw) {
  if (!isPlainObject(raw)) return normalizeConfig(raw);
  const source = {};
  for (const key of CONFIG_KEYS) source[key] = unwrapConfigValue(raw[key]);
  return normalizeConfig(source);
}
function defaultDataDir() {
  const base = process.env.DSH_PROFILE_DIR || process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(base, "dsh-filterer");
}
function defaultVaultPath() {
  return path.join(defaultDataDir(), "vault.json");
}
function defaultStatePath() {
  return path.join(defaultDataDir(), "state.json");
}
function resolveVaultPath(config) {
  return config.vaultPath === void 0 ? defaultVaultPath() : path.resolve(config.vaultPath);
}
function resolveStatePath(config) {
  return config.statePath === void 0 ? defaultStatePath() : path.resolve(config.statePath);
}
export {
  CONFIG_KEYS,
  normalizeConfig,
  readConfig,
  resolveStatePath,
  resolveVaultPath
};
//# sourceMappingURL=config.js.map
