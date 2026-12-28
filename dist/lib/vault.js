import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PUA_ALPHABET_SIZE, PuaTokenTable, containsPua } from "./pua.js";
import { errorMessage, isPlainObject } from "./util.js";
import { PuaTokenTable as PuaTokenTable2 } from "./pua.js";
const DEFAULT_SESSION_KEY = "__default__";
const STORE_VERSION = 2;
class TableStore {
  path;
  persist;
  tables;
  dirty;
  random;
  constructor({ path: storePath, persist = true, random } = {}) {
    if (persist && (typeof storePath !== "string" || storePath.length === 0)) {
      throw new Error("dsh-filterer: a vault path is required when persistence is enabled");
    }
    this.path = storePath;
    this.persist = persist;
    this.tables = /* @__PURE__ */ new Map();
    this.dirty = false;
    this.random = random ?? (() => crypto.randomInt(PUA_ALPHABET_SIZE) / PUA_ALPHABET_SIZE);
    if (persist) this.load();
  }
  /** Return the table for a session, creating it with the given base length. */
  tableFor(sessionKey, idLength) {
    let table = this.tables.get(sessionKey);
    if (table === void 0) {
      table = new PuaTokenTable({ idLength, random: this.random });
      this.tables.set(sessionKey, table);
      this.dirty = true;
    }
    return table;
  }
  get(sessionKey) {
    return this.tables.get(sessionKey);
  }
  get size() {
    let total = 0;
    for (const table of this.tables.values()) total += table.size;
    return total;
  }
  get maxIdLength() {
    let longest = 0;
    for (const table of this.tables.values()) longest = Math.max(longest, table.maxIdLength);
    return longest;
  }
  /** Whether a string may contain a token (fast path before restoring). */
  hasTokenShape(text) {
    return containsPua(text);
  }
  /**
   * Restore known IDs in one pass: the current session's table first, then
   * every other table. Unknown PUA characters are preserved.
   */
  restore(text, sessionKey, transform = (original) => original) {
    if (typeof text !== "string" || text.length === 0 || !containsPua(text)) return text;
    const current = this.tables.get(sessionKey);
    const ordered = [];
    if (current !== void 0) ordered.push(current);
    for (const table of this.tables.values()) {
      if (table !== current) ordered.push(table);
    }
    if (ordered.length === 0) return text;
    let output = "";
    let index = 0;
    while (index < text.length) {
      const code = text.charCodeAt(index);
      if (code < 57344 || code > 63743) {
        output += text[index];
        index += 1;
        continue;
      }
      let matched;
      for (const table of ordered) {
        const match = table.matchAt(text, index);
        if (match !== void 0) {
          matched = match;
          break;
        }
      }
      if (matched === void 0) {
        output += text[index];
        index += 1;
      } else {
        output += transform(matched.original);
        index += matched.length;
      }
    }
    return output;
  }
  /**
   * Index from which a trailing buffer could still grow into a known ID.
   * Returns buffer.length when nothing needs to be held.
   */
  findHoldIndex(buffer) {
    if (this.tables.size === 0 || buffer.length === 0) return buffer.length;
    let runStart = buffer.length;
    while (runStart > 0) {
      const code = buffer.charCodeAt(runStart - 1);
      if (code >= 57344 && code <= 63743) runStart -= 1;
      else break;
    }
    if (runStart === buffer.length) return buffer.length;
    const tables = [...this.tables.values()];
    let index = runStart;
    while (index < buffer.length) {
      let matched;
      for (const table of tables) {
        const match = table.matchAt(buffer, index);
        if (match !== void 0) {
          matched = match;
          break;
        }
      }
      if (matched !== void 0) {
        index += matched.length;
        continue;
      }
      const tail = buffer.slice(index);
      for (const table of tables) {
        if (table.isPartialPrefix(tail)) return index;
      }
      index += 1;
    }
    return buffer.length;
  }
  load() {
    const storePath = this.path;
    if (storePath === void 0) return;
    let text;
    try {
      text = fs.readFileSync(storePath, "utf8");
    } catch (error) {
      if (error instanceof Error && error.code === "ENOENT") return;
      throw new Error(`dsh-filterer: cannot read vault "${storePath}": ${errorMessage(error)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new Error(`dsh-filterer: vault "${storePath}" is not valid JSON: ${errorMessage(error)}`);
    }
    if (!isPlainObject(data) || data.version !== STORE_VERSION || !isPlainObject(data.tables)) {
      throw new Error(`dsh-filterer: vault "${storePath}" has an unsupported format`);
    }
    for (const [sessionKey, value] of Object.entries(data.tables)) {
      if (!isPlainObject(value) || !isPlainObject(value.entries)) {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid table`);
      }
      const idLength = value.idLength;
      const generation = value.generation;
      if (typeof idLength !== "number" || typeof generation !== "number") {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid table`);
      }
      try {
        const table = new PuaTokenTable({
          idLength,
          generation,
          entries: value.entries,
          random: this.random
        });
        this.tables.set(sessionKey, table);
      } catch (error) {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid entry: ${errorMessage(error)}`);
      }
    }
    this.dirty = false;
  }
  flush() {
    if (!this.persist || !this.dirty) return;
    this.save();
    this.dirty = false;
  }
  save() {
    if (!this.persist || this.path === void 0) return;
    const storePath = this.path;
    const directory = path.dirname(storePath);
    fs.mkdirSync(directory, { recursive: true, mode: 448 });
    try {
      fs.chmodSync(directory, 448);
    } catch {
    }
    const tables = Object.fromEntries(
      [...this.tables.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([sessionKey, table]) => [sessionKey, table.toJSON()])
    );
    const data = `${JSON.stringify({ version: STORE_VERSION, tables }, null, 2)}
`;
    const temp = path.join(
      directory,
      `.${path.basename(storePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`
    );
    try {
      fs.writeFileSync(temp, data, { mode: 384 });
      try {
        fs.chmodSync(temp, 384);
      } catch {
      }
      try {
        fs.renameSync(temp, storePath);
      } catch (error) {
        const code = error instanceof Error ? error.code : void 0;
        if (!code || !["EEXIST", "EPERM", "ENOTEMPTY"].includes(code)) throw error;
        fs.rmSync(storePath, { force: true });
        fs.renameSync(temp, storePath);
      }
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
      }
      throw new Error(`dsh-filterer: cannot save vault "${storePath}": ${errorMessage(error)}`);
    }
  }
}
export {
  DEFAULT_SESSION_KEY,
  PuaTokenTable2 as PuaTokenTable,
  TableStore
};
//# sourceMappingURL=vault.js.map
