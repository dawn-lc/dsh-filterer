import { Config as ConfigSchema } from "./lib/config-schema.js";
import { readConfig, resolveStatePath, resolveVaultPath } from "./lib/config.js";
import { registerFilterCommand, registerGuidance } from "./lib/control.js";
import { RefusalDiscovery } from "./lib/discovery.js";
import { SensitiveFilterEngine } from "./lib/engine.js";
import { RedactionMemo } from "./lib/memo.js";
import { installLlmTransportProxy } from "./lib/network.js";
import { resolveRootSessionId } from "./lib/sessions.js";
import { ToggleStore } from "./lib/toggles.js";
import { DEFAULT_SESSION_KEY, TableStore } from "./lib/vault.js";
const name = "dsh-filterer";
const inject = ["llm"];
function apply(ctx, rawConfig) {
  let currentConfig = readConfig(rawConfig);
  const tables = new TableStore({
    path: resolveVaultPath(currentConfig),
    persist: currentConfig.persist
  });
  const memo = new RedactionMemo();
  let engine = new SensitiveFilterEngine({ config: currentConfig, tables, memo });
  const store = new ToggleStore({ path: resolveStatePath(currentConfig), persist: currentConfig.persist });
  const refreshConfig = () => {
    const next = readConfig(rawConfig);
    if (JSON.stringify(next) !== JSON.stringify(currentConfig)) {
      currentConfig = next;
      engine = new SensitiveFilterEngine({ config: currentConfig, tables, memo });
    }
    return currentConfig;
  };
  const resolveWorkspace = (sessionId) => {
    try {
      const agent = ctx.get("agents")?.get?.(sessionId);
      const session = agent?.session;
      const workingDirectory = ctx.get("workingDirectory");
      const root = session !== void 0 && workingDirectory !== void 0 ? workingDirectory.get(session) : void 0;
      return typeof root === "string" ? root : void 0;
    } catch {
      return void 0;
    }
  };
  const sessionIdOf = (options) => {
    if (typeof options?.sessionId === "string" && options.sessionId.length > 0) return options.sessionId;
    try {
      const initiator = ctx.get("agents")?.currentInitiator?.();
      if (typeof initiator?.id === "string" && initiator.id.length > 0) return initiator.id;
    } catch {
    }
    return void 0;
  };
  const sessionKeyOf = (options) => {
    const sessionId = sessionIdOf(options);
    return sessionId === void 0 ? DEFAULT_SESSION_KEY : resolveRootSessionId(ctx, sessionId);
  };
  const shouldFilter = (options) => {
    const config = refreshConfig();
    const explicit = typeof options?.sessionId === "string" && options.sessionId.length > 0 ? options.sessionId : void 0;
    const fallbackSessionId = explicit === void 0 ? sessionIdOf(options) : void 0;
    return store.resolve(explicit, {
      globalEnabled: config.enabled,
      resolveWorkspace,
      fallbackSessionId
    }).enabled;
  };
  const guidanceEnabledFor = (sessionId) => {
    if (typeof sessionId !== "string" || sessionId.length === 0) return false;
    const config = refreshConfig();
    return store.resolve(sessionId, {
      globalEnabled: config.enabled,
      resolveWorkspace
    }).enabled;
  };
  const discovery = new RefusalDiscovery({
    ctx,
    getConfig: () => refreshConfig(),
    getEngine: () => {
      refreshConfig();
      return engine;
    },
    onSaved: () => {
      refreshConfig();
    }
  });
  const observer = {
    shouldObserve: () => discovery.canObserve(),
    refusalKeywords: () => discovery.refusalKeywords(),
    onRefusal: (options, sessionKey, detail) => {
      discovery.handleRefusal(options, sessionKey, detail);
    }
  };
  ctx.effect(() => installLlmTransportProxy(ctx, () => engine, shouldFilter, sessionKeyOf, observer), "dsh-filterer: model transport proxy");
  ctx.effect(() => () => {
    discovery.dispose();
  }, "dsh-filterer: sensitive-word discovery");
  if (currentConfig.registerCommand) registerFilterCommand(ctx, store, () => refreshConfig().enabled);
  if (currentConfig.addGuidance) registerGuidance(ctx, guidanceEnabledFor, () => refreshConfig().guidanceText);
}
export {
  ConfigSchema as Config,
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
