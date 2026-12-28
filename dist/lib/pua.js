const PUA_ALPHABET_START = 57344;
const PUA_ALPHABET_END = 57407;
const PUA_ALPHABET_SIZE = PUA_ALPHABET_END - PUA_ALPHABET_START + 1;
const PUA_ESCAPE = "";
const PUA_ALPHABET = Object.freeze(
  Array.from({ length: PUA_ALPHABET_SIZE }, (_, index) => String.fromCharCode(PUA_ALPHABET_START + index))
);
function isAlphabetChar(char) {
  if (char === void 0 || char.length !== 1) return false;
  const code = char.charCodeAt(0);
  return code >= PUA_ALPHABET_START && code <= PUA_ALPHABET_END;
}
function containsPua(text) {
  return /[\uE000-\uF8FF]/.test(text);
}
function puaSpans(text) {
  const spans = [];
  const regex = /[\uE000-\uF8FF]+/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}
function chooseIdLength(itemCount, hasRules) {
  const count = Number.isFinite(itemCount) && itemCount > 0 ? itemCount : 0;
  let target = Math.max(PUA_ALPHABET_SIZE, count * 4);
  if (hasRules) target = Math.max(target, PUA_ALPHABET_SIZE ** 2);
  let length = 1;
  let capacity = PUA_ALPHABET_SIZE;
  while (capacity < target && length < 12) {
    capacity *= PUA_ALPHABET_SIZE;
    length += 1;
  }
  return length;
}
class PuaTokenTable {
  idLength;
  generation;
  entries;
  reverse;
  usedByGeneration;
  random;
  constructor({ idLength, generation = 0, entries = {}, random = Math.random }) {
    if (!Number.isInteger(idLength) || idLength < 1 || idLength > 12) {
      throw new Error("dsh-filterer: table idLength must be an integer between 1 and 12");
    }
    if (!Number.isInteger(generation) || generation < 0) {
      throw new Error("dsh-filterer: table generation must be a non-negative integer");
    }
    this.idLength = idLength;
    this.generation = generation;
    this.entries = /* @__PURE__ */ new Map();
    this.reverse = /* @__PURE__ */ new Map();
    this.usedByGeneration = /* @__PURE__ */ new Map();
    this.random = random;
    this.loadEntries(entries);
  }
  get size() {
    return this.entries.size;
  }
  /** Longest ID this table can currently emit. */
  get maxIdLength() {
    return this.idLength + 2 * this.generation;
  }
  /** Whether a suffix could still grow into an ID of this table. */
  isPartialPrefix(tail) {
    if (tail.length === 0 || tail.length >= this.maxIdLength) return false;
    let escapes = 0;
    while (escapes < tail.length && tail[escapes] === PUA_ESCAPE) escapes += 1;
    if (escapes > this.generation) return false;
    for (let index = escapes; index < tail.length; index += 1) {
      if (!isAlphabetChar(tail[index])) return false;
    }
    return tail.length < this.idLength + 2 * escapes;
  }
  /** Whether a string is an ID from one of this table's generations. */
  parseId(id) {
    let escapes = 0;
    while (escapes < id.length && id[escapes] === PUA_ESCAPE) escapes += 1;
    const randomLength = this.idLength + escapes;
    if (id.length !== escapes + randomLength) return void 0;
    for (let index = escapes; index < id.length; index += 1) {
      if (!isAlphabetChar(id[index])) return void 0;
    }
    return escapes;
  }
  capacityForGeneration(generation) {
    const capacity = PUA_ALPHABET_SIZE ** (this.idLength + generation);
    return Number.isSafeInteger(capacity) ? capacity : Number.MAX_SAFE_INTEGER;
  }
  usedInGeneration(generation) {
    return this.usedByGeneration.get(generation) ?? 0;
  }
  allocateId(generation) {
    const prefix = PUA_ESCAPE.repeat(generation);
    const randomLength = this.idLength + generation;
    let id = prefix;
    for (let index = 0; index < randomLength; index += 1) {
      const choice = Math.min(PUA_ALPHABET_SIZE - 1, Math.floor(this.random() * PUA_ALPHABET_SIZE));
      id += PUA_ALPHABET[Math.max(0, choice)];
    }
    return id;
  }
  /**
   * Return the stable ID for an original value, allocating a new random ID
   * when needed. Existing known IDs are returned unchanged.
   */
  getToken(original, avoidText = "") {
    const existing = this.reverse.get(original);
    if (existing !== void 0) return existing;
    for (let attempt = 0; attempt < 1e5; attempt += 1) {
      let advanced = 0;
      while (this.usedInGeneration(this.generation) >= this.capacityForGeneration(this.generation) && advanced < 32) {
        this.generation += 1;
        advanced += 1;
      }
      const id = this.allocateId(this.generation);
      if (this.entries.has(id)) continue;
      if (avoidText.includes(id)) continue;
      this.entries.set(id, original);
      this.reverse.set(original, id);
      this.usedByGeneration.set(this.generation, this.usedInGeneration(this.generation) + 1);
      return id;
    }
    throw new Error("dsh-filterer: could not allocate a unique PUA token");
  }
  getOriginal(id) {
    return this.entries.get(id);
  }
  /**
   * Match one known ID at the given offset. Returns undefined when the text at
   * that offset is not an ID of this table.
   */
  matchAt(text, index) {
    if (index < 0 || index >= text.length) return void 0;
    let escapes = 0;
    while (index + escapes < text.length && text[index + escapes] === PUA_ESCAPE) {
      escapes += 1;
      if (escapes > this.generation) return void 0;
    }
    const start = index + escapes;
    const end = start + this.idLength + escapes;
    if (end > text.length) return void 0;
    for (let cursor = start; cursor < end; cursor += 1) {
      if (!isAlphabetChar(text[cursor])) return void 0;
    }
    const id = text.slice(index, end);
    const original = this.entries.get(id);
    if (original === void 0) return void 0;
    return { id, original, length: end - index };
  }
  /** Load entries, validating every ID against this table's generation code. */
  loadEntries(entries) {
    this.entries.clear();
    this.reverse.clear();
    this.usedByGeneration.clear();
    let maxGeneration = this.generation;
    for (const [id, original] of Object.entries(entries)) {
      const generation = typeof id === "string" ? this.parseId(id) : void 0;
      if (generation === void 0 || typeof original !== "string" || original.length === 0) {
        throw new Error("dsh-filterer: table contains an invalid entry");
      }
      this.entries.set(id, original);
      if (!this.reverse.has(original)) this.reverse.set(original, id);
      this.usedByGeneration.set(generation, this.usedInGeneration(generation) + 1);
      if (generation > maxGeneration) maxGeneration = generation;
    }
    this.generation = maxGeneration;
  }
  toJSON() {
    const entries = Object.fromEntries(
      [...this.entries.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    );
    return { idLength: this.idLength, generation: this.generation, entries };
  }
}
export {
  PUA_ALPHABET,
  PUA_ALPHABET_END,
  PUA_ALPHABET_SIZE,
  PUA_ALPHABET_START,
  PUA_ESCAPE,
  PuaTokenTable,
  chooseIdLength,
  containsPua,
  isAlphabetChar,
  puaSpans
};
//# sourceMappingURL=pua.js.map
