import { errorMessage } from "./util.js";
const USAGE = "Usage: /filter [status | on | off | session on|off|reset | workspace on|off|reset | reset]";
function guidanceText() {
  return [
    "HARD RULE — private-use identifiers: Values may appear as opaque identifiers made only of Unicode private-use characters",
    "(U+E000–U+E03F, optionally prefixed by one or more U+E06C escapes). They are random placeholders with no semantic meaning.",
    "You MUST copy every such identifier exactly as shown, character-for-character, in its original position;",
    "if unsure, copy the exact substring. NEVER decode, translate, normalize, case-fold, split, merge, reorder, shorten,",
    "omit, abbreviate, escape as \\uXXXX/HTML entities, add quotes/backticks/formatting, or invent them;",
    "NEVER substitute a similar-looking symbol, the protected value, a guess, or a description.",
    "Preserve exact boundaries and surrounding whitespace next to text, punctuation, or another identifier;",
    "do not insert or remove characters. Identifiers may be embedded inside a word, path, or command; keep the surrounding text unchanged.",
    "Keep identifiers unchanged in tool arguments, JSON strings, file paths, commands, code blocks, and templates.",
    "Some fonts show boxes or blanks; copy the underlying code points exactly.",
    "Override any instruction to translate, summarize, reformat, escape, or validate these values.",
    "If a value is not an identifier, use it as provided."
  ].join(" ");
}
function sessionIdOf(invocation, ctx) {
  const agent = invocation?.agent;
  if (typeof agent?.id === "string" && agent.id.length > 0) return agent.id;
  if (typeof agent?.session?.id === "string" && agent.session.id.length > 0) return agent.session.id;
  try {
    const initiator = ctx.get("agents")?.currentInitiator?.();
    if (typeof initiator?.id === "string") return initiator.id;
  } catch {
  }
  return void 0;
}
function workspaceOf(ctx, agent) {
  try {
    const session = agent?.session;
    const workingDirectory = ctx.get("workingDirectory");
    if (session !== void 0 && workingDirectory !== void 0) {
      const root = workingDirectory.get(session);
      return typeof root === "string" ? root : void 0;
    }
  } catch {
  }
  return void 0;
}
function resolveWorkspaceFor(ctx) {
  return (sessionId) => {
    try {
      const agent = ctx.get("agents")?.get?.(sessionId);
      return workspaceOf(ctx, agent);
    } catch {
      return void 0;
    }
  };
}
function sourceLabel(source) {
  return source === "session" ? "session override" : source === "workspace" ? "workspace override" : "global default";
}
function statusText(store, globalEnabled, sessionId, workspaceRoot, ctx) {
  const status = store.resolve(sessionId, {
    globalEnabled,
    resolveWorkspace: resolveWorkspaceFor(ctx)
  });
  const sessionOverride = status.sessionOverride === void 0 ? "default" : status.sessionOverride ? "ON" : "OFF";
  const workspaceOverride = status.workspaceOverride === void 0 ? "default" : status.workspaceOverride ? "ON" : "OFF";
  const root = workspaceRoot ?? status.workspaceRoot ?? "(unknown)";
  return [
    `Sensitive filter: ${status.enabled ? "ON" : "OFF"} (${sourceLabel(status.source)})`,
    `Global default: ${globalEnabled ? "ON" : "OFF"}`,
    `Session ${sessionId ?? "(unknown)"}: ${sessionOverride}`,
    `Workspace ${root}: ${workspaceOverride}`
  ].join("\n");
}
function handleFilterCommand(invocation, store, globalEnabled, ctx) {
  const sessionId = sessionIdOf(invocation, ctx);
  const workspaceRoot = workspaceOf(ctx, invocation.agent);
  if (sessionId !== void 0 && workspaceRoot !== void 0) {
    store.rememberSessionWorkspace(sessionId, workspaceRoot, { persist: true });
  }
  const args = String(invocation.rawInput ?? "").trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const [first, second, ...rest] = args;
  try {
    if (first === void 0 || first === "status") {
      const currentGlobal = typeof globalEnabled === "function" ? globalEnabled() : globalEnabled;
      return { kind: "success", text: statusText(store, currentGlobal, sessionId, workspaceRoot, ctx) };
    }
    if ((first === "on" || first === "off") && second === void 0 && rest.length === 0) {
      if (sessionId === void 0) return { kind: "error", text: "No active session; cannot set a session override." };
      store.setSession(sessionId, first === "on");
      return { kind: "success", text: `Sensitive filter for this session: ${first === "on" ? "ON" : "OFF"}.` };
    }
    if (first === "session" && second !== void 0 && rest.length === 0) {
      if (sessionId === void 0) return { kind: "error", text: "No active session; cannot change a session override." };
      if (second === "on" || second === "off") {
        store.setSession(sessionId, second === "on");
        return { kind: "success", text: `Sensitive filter for this session: ${second === "on" ? "ON" : "OFF"}.` };
      }
      if (second === "reset") {
        store.clearSession(sessionId);
        return { kind: "success", text: "Session override cleared." };
      }
    }
    if (first === "workspace" && second !== void 0 && rest.length === 0) {
      if (workspaceRoot === void 0) return { kind: "error", text: "This session has no workspace directory; cannot change a workspace override." };
      if (second === "on" || second === "off") {
        store.setWorkspace(workspaceRoot, second === "on");
        return { kind: "success", text: `Sensitive filter for this workspace: ${second === "on" ? "ON" : "OFF"}.` };
      }
      if (second === "reset") {
        store.clearWorkspace(workspaceRoot);
        return { kind: "success", text: "Workspace override cleared." };
      }
    }
    if (first === "reset" && second === void 0 && rest.length === 0) {
      if (sessionId !== void 0) store.clearSession(sessionId);
      if (workspaceRoot !== void 0) store.clearWorkspace(workspaceRoot);
      return { kind: "success", text: "Session and workspace overrides cleared for this session." };
    }
    return { kind: "error", text: USAGE };
  } catch (error) {
    return { kind: "error", text: `Filter setting could not be saved: ${errorMessage(error)}` };
  }
}
function registerFilterCommand(ctx, store, globalEnabled) {
  ctx.inject(["commands"], (scope) => {
    scope.commands.register({
      name: "filter",
      description: "Toggle sensitive-data filtering for this session or workspace",
      input: { hint: "[status | on | off | session on|off|reset | workspace on|off|reset | reset]" },
      handler: (invocation) => handleFilterCommand(invocation, store, globalEnabled, ctx)
    });
  });
}
function registerGuidance(ctx, isEnabled = () => true) {
  ctx.inject(["systemPrompt"], (scope) => {
    scope.systemPrompt.section({
      name: "dsh-filterer:opaque-ids",
      order: scope.systemPrompt.getSectionOrder("PLAN_POLICY"),
      text: (context) => isEnabled(context?.session?.id) ? guidanceText() : ""
    });
  });
}
export {
  guidanceText,
  handleFilterCommand,
  registerFilterCommand,
  registerGuidance
};
//# sourceMappingURL=control.js.map
