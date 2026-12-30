import { RedactionMemo } from "./memo.js";
import { chooseIdLength, puaSpans } from "./pua.js";
import { StickyMatcher } from "./sticky.js";
import { errorMessage } from "./util.js";
import { DEFAULT_SESSION_KEY, TableStore } from "./vault.js";
const STICKY_PRIORITY = 70;
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function overlaps(start, end, spans) {
  for (const [otherStart, otherEnd] of spans) {
    if (start < otherEnd && end > otherStart) return true;
  }
  return false;
}
function compileFlags(rawFlags, { forceGlobal = true } = {}) {
  if (typeof rawFlags !== "string") throw new Error("flags must be a string");
  const flags = new Set(rawFlags.split("").filter((flag) => flag !== "g" && flag !== "y" && flag !== "d"));
  if (forceGlobal) {
    flags.add("g");
    flags.add("d");
  }
  return [...flags].sort().join("");
}
function compileExclude(ruleName, entries, flags) {
  return entries.map((entry, index) => {
    if (entry instanceof RegExp) {
      return new RegExp(entry.source, entry.flags.replace(/[gy]/g, ""));
    }
    try {
      return new RegExp(entry, compileFlags(flags, { forceGlobal: false }).replace(/[dy]/g, ""));
    } catch (error) {
      throw new Error(`dsh-filterer: invalid exclude regex at ${ruleName}.exclude[${index}]: ${errorMessage(error)}`);
    }
  });
}
function compileRule(definition, fallbackPriority) {
  const name = definition.name ?? "unnamed-rule";
  if (definition.enabled === false) throw new Error(`dsh-filterer: ${name} is disabled and must not be compiled`);
  const group = definition.group ?? 0;
  const priority = definition.priority ?? fallbackPriority;
  if (typeof definition.pattern !== "string" || definition.pattern.length === 0) {
    throw new Error(`dsh-filterer: ${name} must have a non-empty pattern`);
  }
  if (!Number.isInteger(group) || group < 0) {
    throw new Error(`dsh-filterer: ${name}.group must be a non-negative integer`);
  }
  if (typeof priority !== "number" || !Number.isFinite(priority)) {
    throw new Error(`dsh-filterer: ${name}.priority must be a finite number`);
  }
  let regex;
  try {
    regex = new RegExp(definition.pattern, compileFlags(definition.flags ?? ""));
  } catch (error) {
    throw new Error(`dsh-filterer: invalid regex for ${name}: ${errorMessage(error)}`);
  }
  const excludes = compileExclude(name, definition.exclude ?? [], definition.flags ?? "");
  return { regex, group, priority, excludes };
}
const EXAMPLE_RULES = Object.freeze([
  {
    id: "example-placeholder",
    name: "example-placeholder",
    pattern: String.raw`\bEXAMPLE_SECRET_[A-Za-z0-9]+\b`,
    flags: "g",
    priority: 10
  }
]);
function editorRules(config) {
  return [
    ...EXAMPLE_RULES.map((rule) => ({
      id: rule.id ?? rule.name ?? "example-placeholder",
      enabled: config.exampleRule,
      name: rule.name ?? "example-placeholder",
      pattern: rule.pattern,
      flags: rule.flags ?? "",
      group: rule.group ?? 0,
      priority: rule.priority ?? 10,
      exclude: (rule.exclude ?? []).map((entry) => typeof entry === "string" ? entry : entry.source),
      builtin: true
    })),
    ...config.rules.map((rule) => ({
      id: rule.id ?? rule.name,
      enabled: rule.enabled,
      name: rule.name,
      pattern: rule.pattern,
      flags: rule.flags,
      group: rule.group,
      priority: rule.priority,
      exclude: [...rule.exclude],
      builtin: false
    }))
  ];
}
class SensitiveFilterEngine {
  tables;
  memo;
  rules;
  idLength;
  batchDepth = 0;
  stickyCache;
  constructor({ config, tables, memo }) {
    this.tables = tables;
    this.memo = memo ?? new RedactionMemo();
    const enabledRules = config.rules.filter((rule) => rule.enabled).length + (config.exampleRule ? 1 : 0);
    this.idLength = chooseIdLength(config.sensitiveWords.length + enabledRules, enabledRules > 0);
    const rules = [];
    if (config.caseSensitive === false) {
      for (const [index, word] of config.sensitiveWords.entries()) {
        rules.push(compileRule({
          name: `literal-${index + 1}`,
          pattern: escapeRegExp(word),
          flags: "i",
          priority: 70
        }, 70));
      }
    } else {
      for (const [index, word] of config.sensitiveWords.entries()) {
        rules.push(compileRule({
          name: `literal-${index + 1}`,
          pattern: escapeRegExp(word),
          priority: 70
        }, 70));
      }
    }
    for (const rule of config.rules) {
      if (!rule.enabled) continue;
      rules.push(compileRule(rule, 80));
    }
    if (config.exampleRule) {
      for (const rule of EXAMPLE_RULES) rules.push(compileRule(rule, 10));
    }
    this.rules = rules;
  }
  get hasRules() {
    return this.rules.length > 0;
  }
  /** Defer table persistence until the matching {@link endBatch}. */
  beginBatch() {
    if (this.batchDepth === 0) this.stickyCache = void 0;
    this.batchDepth += 1;
  }
  /** Flush once when the outermost batch completes. */
  endBatch() {
    this.batchDepth = Math.max(0, this.batchDepth - 1);
    if (this.batchDepth === 0) this.tables.flush();
  }
  /** Occurrences of values already protected in this session's table. */
  stickyCandidates(text, table, existing) {
    if (table.size === 0) return [];
    let cache = this.stickyCache;
    if (cache === void 0 || cache.table !== table || this.batchDepth === 0 && cache.size !== table.size) {
      cache = { table, size: table.size, matcher: new StickyMatcher(table.entries.values()) };
      this.stickyCache = cache;
    }
    const candidates = [];
    for (const match of cache.matcher.find(text)) {
      if (overlaps(match.start, match.end, existing)) continue;
      candidates.push({ start: match.start, end: match.end, value: match.value, priority: STICKY_PRIORITY });
    }
    return candidates;
  }
  /**
   * Replace every rule match with a random PUA ID from the session's table.
   * Existing PUA sequences are protected and left untouched.
   */
  redact(text, sessionKey = DEFAULT_SESSION_KEY) {
    if (typeof text !== "string" || text.length === 0) {
      return { text, changed: false };
    }
    const table = this.tables.get(sessionKey);
    const hasSticky = table !== void 0 && table.size > 0;
    if (!this.hasRules && !hasSticky) return { text, changed: false };
    const existing = puaSpans(text);
    const candidates = [];
    for (const rule of this.rules) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(text)) !== null) {
        if (match[0].length === 0) {
          if (rule.regex.lastIndex === match.index) rule.regex.lastIndex += 1;
          if (rule.regex.lastIndex > text.length) break;
          continue;
        }
        const value = match[rule.group];
        const indices = match.indices?.[rule.group];
        if (typeof value !== "string" || value.length === 0 || indices === void 0) continue;
        const [start, end] = indices;
        if (end <= start || overlaps(start, end, existing)) continue;
        if (rule.excludes.some((regex) => regex.test(value))) continue;
        candidates.push({ start, end, value, priority: rule.priority });
      }
    }
    const sticky = table !== void 0 && table.size > 0 ? this.stickyCandidates(text, table, existing) : [];
    if (candidates.length === 0 && sticky.length === 0) return { text, changed: false };
    const current = sticky.length === 0 ? candidates : candidates.filter((candidate) => sticky.every((match) => !overlaps(candidate.start, candidate.end, [[match.start, match.end]]) || candidate.start <= match.start && candidate.end >= match.end));
    const combined = sticky.length === 0 ? current : [...current, ...sticky];
    combined.sort((left, right) => right.priority - left.priority || left.start - right.start || right.end - right.start - (left.end - left.start));
    const selected = [];
    for (const candidate of combined) {
      if (overlaps(candidate.start, candidate.end, selected.map((item) => [item.start, item.end]))) continue;
      selected.push(candidate);
    }
    selected.sort((left, right) => left.start - right.start);
    const tokenTable = table ?? this.tables.tableFor(sessionKey, this.idLength);
    const pieces = [];
    let cursor = 0;
    let changed = false;
    for (const candidate of selected) {
      pieces.push(text.slice(cursor, candidate.start));
      const replacement = this.tokenizeValue(candidate.value, text, tokenTable);
      pieces.push(replacement);
      cursor = candidate.end;
      if (replacement !== candidate.value) changed = true;
    }
    pieces.push(text.slice(cursor));
    if (!changed) return { text, changed: false };
    const redacted = pieces.join("");
    if (this.batchDepth === 0) this.tables.flush();
    return { text: redacted, changed: true };
  }
  tokenizeValue(value, avoidText, table) {
    if (!value.includes("\n") && !value.includes("\r")) {
      return table.getToken(value, avoidText);
    }
    const parts = value.split(/(\r\n|\n|\r)/);
    let output = "";
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? "";
      if (index % 2 === 1) {
        output += part;
      } else if (part.length > 0) {
        output += table.getToken(part, avoidText);
      }
    }
    return output;
  }
  /**
   * Replace known PUA IDs with their original values. The current session's
   * table is consulted first, then every other table; unknown PUA characters
   * are preserved.
   */
  restore(text, sessionKey = DEFAULT_SESSION_KEY) {
    return this.tables.restore(text, sessionKey);
  }
}
export {
  EXAMPLE_RULES,
  SensitiveFilterEngine,
  editorRules
};
//# sourceMappingURL=engine.js.map
