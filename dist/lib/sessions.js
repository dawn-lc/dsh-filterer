function parentSessionIdOf(ctx, sessionId) {
  try {
    const fromStore = ctx.get("sessions")?.get?.(sessionId);
    const fromAgent = ctx.get("agents")?.get?.(sessionId)?.session;
    const parent = (fromStore ?? fromAgent)?.header?.parentSession;
    return typeof parent === "string" && parent.length > 0 ? parent : void 0;
  } catch {
    return void 0;
  }
}
function resolveRootSessionId(ctx, sessionId) {
  let current = sessionId;
  const seen = /* @__PURE__ */ new Set();
  while (current.length > 0 && !seen.has(current)) {
    seen.add(current);
    const parent = parentSessionIdOf(ctx, current);
    if (parent === void 0) return current;
    current = parent;
  }
  return current;
}
export {
  resolveRootSessionId
};
//# sourceMappingURL=sessions.js.map
