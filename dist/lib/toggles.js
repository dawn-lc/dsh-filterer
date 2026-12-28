import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorMessage, isPlainObject } from "./util.js";
const STATE_VERSION = 1;
function validateBooleanMap(value, label) {
  if (!isPlainObject(value)) throw new Error(`dsh-filterer: state ${label} must be an object`);
  for (const [key, enabled] of Object.entries(value)) {
    if (typeof key !== "string" || key.length === 0 || typeof enabled !== "boolean") {
      throw new Error(`dsh-filterer: state ${label} contains an invalid entry`);
    }
  }
}
function validateStringMap(value, label) {
  if (!isPlainObject(value)) throw new Error(`dsh-filterer: state ${label} must be an object`);
  for (const [key, item] of Object.entries(value)) {
    if (typeof key !== "string" || key.length === 0 || typeof item !== "string" || item.length === 0) {
      throw new Error(`dsh-filterer: state ${label} contains an invalid entry`);
    }
  }
}
function normalizeWorkspaceRoot(root) {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
class ToggleStore {
  path;
  persist;
  sessions;
  workspaces;
  sessionWorkspaces;
  constructor({ path: statePath, persist = true } = {}) {
    if (persist && (typeof statePath !== "string" || statePath.length === 0)) {
      throw new Error("dsh-filterer: a state path is required when persistence is enabled");
    }
    this.path = statePath;
    this.persist = persist;
    this.sessions = /* @__PURE__ */ new Map();
    this.workspaces = /* @__PURE__ */ new Map();
    this.sessionWorkspaces = /* @__PURE__ */ new Map();
    if (persist) this.load();
  }
  load() {
    const statePath = this.path;
    if (statePath === void 0) return;
    let text;
    try {
      text = fs.readFileSync(statePath, "utf8");
    } catch (error) {
      if (error instanceof Error && error.code === "ENOENT") return;
      throw new Error(`dsh-filterer: cannot read state "${statePath}": ${errorMessage(error)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new Error(`dsh-filterer: state "${statePath}" is not valid JSON: ${errorMessage(error)}`);
    }
    if (!isPlainObject(data) || data.version !== STATE_VERSION) {
      throw new Error(`dsh-filterer: state "${statePath}" has an unsupported format`);
    }
    const sessions = data.sessions;
    const workspaces = data.workspaces;
    const sessionWorkspaces = data.sessionWorkspaces;
    validateBooleanMap(sessions, "sessions");
    validateBooleanMap(workspaces, "workspaces");
    validateStringMap(sessionWorkspaces, "sessionWorkspaces");
    this.sessions = new Map(Object.entries(sessions));
    this.workspaces = new Map(Object.entries(workspaces));
    this.sessionWorkspaces = new Map(Object.entries(sessionWorkspaces));
  }
  save() {
    if (!this.persist || this.path === void 0) return;
    const statePath = this.path;
    const directory = path.dirname(statePath);
    fs.mkdirSync(directory, { recursive: true, mode: 448 });
    try {
      fs.chmodSync(directory, 448);
    } catch {
    }
    const data = `${JSON.stringify({
      version: STATE_VERSION,
      sessions: Object.fromEntries([...this.sessions.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      workspaces: Object.fromEntries([...this.workspaces.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      sessionWorkspaces: Object.fromEntries([...this.sessionWorkspaces.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    }, null, 2)}
`;
    const temp = path.join(
      directory,
      `.${path.basename(statePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`
    );
    try {
      fs.writeFileSync(temp, data, { mode: 384 });
      try {
        fs.chmodSync(temp, 384);
      } catch {
      }
      try {
        fs.renameSync(temp, statePath);
      } catch (error) {
        const code = error instanceof Error ? error.code : void 0;
        if (!code || !["EEXIST", "EPERM", "ENOTEMPTY"].includes(code)) throw error;
        fs.rmSync(statePath, { force: true });
        fs.renameSync(temp, statePath);
      }
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
      }
      throw new Error(`dsh-filterer: cannot save state "${statePath}": ${errorMessage(error)}`);
    }
  }
  setSession(sessionId, enabled) {
    if (typeof sessionId !== "string" || sessionId.length === 0) throw new Error("dsh-filterer: sessionId is required");
    this.sessions.set(sessionId, enabled === true);
    this.save();
  }
  setWorkspace(root, enabled) {
    if (typeof root !== "string" || root.length === 0) throw new Error("dsh-filterer: workspace root is required");
    const key = normalizeWorkspaceRoot(root);
    this.workspaces.set(key, enabled === true);
    this.save();
  }
  clearSession(sessionId) {
    this.sessions.delete(sessionId);
    this.save();
  }
  clearWorkspace(root) {
    this.workspaces.delete(normalizeWorkspaceRoot(root));
    this.save();
  }
  rememberSessionWorkspace(sessionId, root, { persist = false } = {}) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    if (typeof root !== "string" || root.length === 0) return;
    const resolved = path.resolve(root);
    if (this.sessionWorkspaces.get(sessionId) === resolved) return;
    this.sessionWorkspaces.set(sessionId, resolved);
    if (persist) this.save();
  }
  /**
   * Resolve the effective switch for one model call.
   * @param sessionId - request session id, if any.
   * @param options - global default and optional live workspace resolver.
   * @returns effective switch and its source.
   */
  resolve(sessionId, { globalEnabled = false, resolveWorkspace, fallbackSessionId } = {}) {
    const effectiveSessionId = sessionId ?? fallbackSessionId;
    let workspaceRoot;
    if (effectiveSessionId !== void 0 && typeof resolveWorkspace === "function") {
      try {
        const resolved = resolveWorkspace(effectiveSessionId);
        if (typeof resolved === "string" && resolved.length > 0) {
          workspaceRoot = path.resolve(resolved);
          this.rememberSessionWorkspace(effectiveSessionId, workspaceRoot);
        }
      } catch {
      }
    }
    if (workspaceRoot === void 0 && effectiveSessionId !== void 0) {
      workspaceRoot = this.sessionWorkspaces.get(effectiveSessionId);
    }
    const sessionOverride = effectiveSessionId === void 0 ? void 0 : this.sessions.get(effectiveSessionId);
    const workspaceOverride = workspaceRoot === void 0 ? void 0 : this.workspaces.get(normalizeWorkspaceRoot(workspaceRoot));
    const source = sessionOverride !== void 0 ? "session" : workspaceOverride !== void 0 ? "workspace" : "global";
    const enabled = sessionOverride ?? workspaceOverride ?? globalEnabled === true;
    return {
      enabled,
      source,
      ...effectiveSessionId === void 0 ? {} : { sessionId: effectiveSessionId },
      ...sessionOverride === void 0 ? {} : { sessionOverride },
      ...workspaceRoot === void 0 ? {} : { workspaceRoot },
      ...workspaceOverride === void 0 ? {} : { workspaceOverride },
      globalEnabled: globalEnabled === true
    };
  }
}
export {
  ToggleStore,
  normalizeWorkspaceRoot
};
//# sourceMappingURL=toggles.js.map
