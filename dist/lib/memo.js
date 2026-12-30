import crypto from "node:crypto";
function memoSignature(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    return void 0;
  }
  if (text === void 0) return void 0;
  return crypto.createHash("sha256").update(text).digest("hex");
}
class RedactionMemo {
  maxSessions;
  sessions = /* @__PURE__ */ new Map();
  constructor({ maxSessions = 32 } = {}) {
    this.maxSessions = Math.max(1, Math.floor(maxSessions));
  }
  get(sessionKey, key, signature) {
    const session = this.sessions.get(sessionKey);
    if (session === void 0) return { hit: false };
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, session);
    const entry = session.entries.get(key);
    if (entry === void 0 || entry.signature !== signature) return { hit: false };
    return { hit: true, value: entry.value };
  }
  set(sessionKey, key, signature, value) {
    let session = this.sessions.get(sessionKey);
    if (session === void 0) {
      session = { entries: /* @__PURE__ */ new Map() };
      this.sessions.set(sessionKey, session);
      while (this.sessions.size > this.maxSessions) {
        const oldest = this.sessions.keys().next().value;
        if (oldest === void 0) break;
        this.sessions.delete(oldest);
      }
    } else {
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, session);
    }
    session.entries.set(key, { signature, value });
  }
  clear() {
    this.sessions.clear();
  }
}
export {
  RedactionMemo,
  memoSignature
};
//# sourceMappingURL=memo.js.map
