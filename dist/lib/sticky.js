class StickyMatcher {
  root = { next: /* @__PURE__ */ new Map(), fail: void 0, outputs: [] };
  patternCount = 0;
  constructor(patterns) {
    const seen = /* @__PURE__ */ new Set();
    for (const pattern of patterns) {
      if (pattern.length === 0 || seen.has(pattern)) continue;
      seen.add(pattern);
      this.patternCount += 1;
      let node = this.root;
      for (let index = 0; index < pattern.length; index += 1) {
        const code = pattern.charCodeAt(index);
        let child = node.next.get(code);
        if (child === void 0) {
          child = { next: /* @__PURE__ */ new Map(), fail: void 0, outputs: [] };
          node.next.set(code, child);
        }
        node = child;
      }
      node.outputs.push(pattern.length);
    }
    this.buildFailures();
  }
  get size() {
    return this.patternCount;
  }
  buildFailures() {
    const queue = [];
    for (const child of this.root.next.values()) {
      child.fail = this.root;
      queue.push(child);
    }
    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head];
      for (const [code, child] of node.next) {
        let fallback = node.fail ?? this.root;
        while (fallback !== this.root && !fallback.next.has(code)) {
          fallback = fallback.fail ?? this.root;
        }
        const target = fallback.next.get(code);
        child.fail = target !== void 0 && target !== child ? target : this.root;
        if (child.fail.outputs.length > 0) child.outputs.push(...child.fail.outputs);
        queue.push(child);
      }
    }
  }
  /** Return every occurrence of every pattern, including overlapping ones. */
  find(text) {
    if (this.patternCount === 0 || text.length === 0) return [];
    const matches = [];
    let node = this.root;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      while (node !== this.root && !node.next.has(code)) {
        node = node.fail ?? this.root;
      }
      node = node.next.get(code) ?? this.root;
      for (const length of node.outputs) {
        const start = index - length + 1;
        matches.push({ start, end: index + 1, value: text.slice(start, index + 1) });
      }
    }
    return matches;
  }
}
export {
  StickyMatcher
};
//# sourceMappingURL=sticky.js.map
