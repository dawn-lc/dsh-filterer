import { memoSignature } from "./memo.js";
import { isDiscoveryCall, refusalDetailFromChunk, refusalDetailFromError } from "./refusal.js";
import { errorMessage, isPlainObject } from "./util.js";
import { DEFAULT_SESSION_KEY } from "./vault.js";
function defineValue(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true
  });
}
function redactJsonValue(value, engine, sessionKey, depth = 0) {
  if (depth > 64) return { value, changed: false };
  if (typeof value === "string") {
    const result = engine.redact(value, sessionKey);
    return result.changed ? { value: result.text, changed: true } : { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed2 = false;
    const output2 = value.map((item) => {
      const result = redactJsonValue(item, engine, sessionKey, depth + 1);
      if (result.changed) changed2 = true;
      return result.value;
    });
    return changed2 ? { value: output2, changed: true } : { value, changed: false };
  }
  if (!isPlainObject(value)) return { value, changed: false };
  let changed = false;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    const result = redactJsonValue(child, engine, sessionKey, depth + 1);
    if (result.changed) changed = true;
    defineValue(output, key, result.value);
  }
  return changed ? { value: output, changed: true } : { value, changed: false };
}
function redactToolArguments(raw, engine, sessionKey = DEFAULT_SESSION_KEY) {
  if (typeof raw !== "string" || raw.length === 0) return raw;
  try {
    const parsed = JSON.parse(raw);
    const result = redactJsonValue(parsed, engine, sessionKey);
    return result.changed ? JSON.stringify(result.value) : raw;
  } catch {
    return engine.redact(raw, sessionKey).text;
  }
}
function restoreJsonText(raw, engine, sessionKey = DEFAULT_SESSION_KEY) {
  if (typeof raw !== "string" || raw.length === 0 || !engine.tables.hasTokenShape(raw)) return raw;
  return engine.tables.restore(raw, sessionKey, (original) => JSON.stringify(original).slice(1, -1));
}
function redactContentBlock(block, engine, sessionKey) {
  if (!isPlainObject(block)) return block;
  if (typeof block.text === "string") {
    const result = engine.redact(block.text, sessionKey);
    return result.changed ? { ...block, text: result.text } : block;
  }
  if (block.type === "tool-call") {
    if (typeof block.arguments !== "string") return block;
    const argumentsText = redactToolArguments(block.arguments, engine, sessionKey);
    return argumentsText === block.arguments ? block : { ...block, arguments: argumentsText };
  }
  if (block.type === "image" || block.type === "file") {
    const attachment = block.attachment;
    if (!isPlainObject(attachment) || typeof attachment.name !== "string") return block;
    const result = engine.redact(attachment.name, sessionKey);
    return result.changed ? { ...block, attachment: { ...attachment, name: result.text } } : block;
  }
  return block;
}
function redactMessage(message, engine, sessionKey) {
  if (!isPlainObject(message)) return message;
  if (typeof message.content === "string") {
    const result = engine.redact(message.content, sessionKey);
    return result.changed ? { ...message, content: result.text } : message;
  }
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  const content = message.content.map((block) => {
    const next = redactContentBlock(block, engine, sessionKey);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? { ...message, content } : message;
}
function cachedRedaction(engine, sessionKey, key, source, compute) {
  const signature = memoSignature(source);
  if (signature === void 0) return compute();
  const cached = engine.memo.get(sessionKey, key, signature);
  if (cached.hit) return cached.value;
  const result = compute();
  engine.memo.set(sessionKey, key, signature, result);
  return result;
}
function redactMessageStable(message, engine, sessionKey) {
  if (!isPlainObject(message) || typeof message.id !== "string" || message.id.length === 0) {
    return redactMessage(message, engine, sessionKey);
  }
  const id = message.id;
  const result = cachedRedaction(engine, sessionKey, `message:${id}`, [message.role, message.content], () => {
    const next = redactMessage(message, engine, sessionKey);
    if (next === message || !isPlainObject(next)) return { changed: false, value: void 0 };
    return { changed: true, value: next.content };
  });
  return result.changed ? { ...message, content: result.value } : message;
}
function redactSchemaNode(node, engine, sessionKey, depth = 0) {
  if (depth > 64) return node;
  if (Array.isArray(node)) {
    let changed2 = false;
    const output2 = node.map((item) => {
      const next = redactSchemaNode(item, engine, sessionKey, depth + 1);
      if (next !== item) changed2 = true;
      return next;
    });
    return changed2 ? output2 : node;
  }
  if (!isPlainObject(node)) return node;
  let changed = false;
  const output = {};
  for (const [key, value] of Object.entries(node)) {
    let next = value;
    if (key === "description" || key === "title") {
      if (typeof value === "string") {
        const result = engine.redact(value, sessionKey);
        if (result.changed) next = result.text;
      } else {
        next = redactSchemaNode(value, engine, sessionKey, depth + 1);
      }
    } else if (key === "default" || key === "examples") {
      next = redactJsonValue(value, engine, sessionKey).value;
    } else if (typeof value === "object" && value !== null) {
      next = redactSchemaNode(value, engine, sessionKey, depth + 1);
    }
    if (next !== value) changed = true;
    defineValue(output, key, next);
  }
  return changed ? output : node;
}
function redactToolSchemas(tools, engine, sessionKey) {
  if (!Array.isArray(tools)) return tools;
  let changed = false;
  const output = tools.map((tool) => {
    if (!isPlainObject(tool)) return tool;
    let toolChanged = false;
    const next = { ...tool };
    for (const key of ["description", "title"]) {
      const value = tool[key];
      if (typeof value === "string") {
        const result = engine.redact(value, sessionKey);
        if (result.changed) {
          next[key] = result.text;
          toolChanged = true;
        }
      }
    }
    if (tool.parameters !== void 0) {
      const parameters = redactSchemaNode(tool.parameters, engine, sessionKey);
      if (parameters !== tool.parameters) {
        next.parameters = parameters;
        toolChanged = true;
      }
    }
    if (toolChanged) changed = true;
    return toolChanged ? next : tool;
  });
  return changed ? output : tools;
}
function redactToolHistory(history, engine, sessionKey) {
  if (!isPlainObject(history)) return history;
  let changed = false;
  const next = { ...history };
  if (Array.isArray(history.tools)) {
    const tools = redactToolSchemas(history.tools, engine, sessionKey);
    if (tools !== history.tools) {
      next.tools = tools;
      changed = true;
    }
  }
  if (Array.isArray(history.updates)) {
    let updatesChanged = false;
    const updates = history.updates.map((update) => {
      if (!isPlainObject(update) || !Array.isArray(update.additions)) return update;
      const additions = redactToolSchemas(update.additions, engine, sessionKey);
      if (additions === update.additions) return update;
      updatesChanged = true;
      return { ...update, additions };
    });
    if (updatesChanged) {
      next.updates = updates;
      changed = true;
    }
  }
  return changed ? next : history;
}
function redactToolsStable(tools, engine, sessionKey) {
  if (!Array.isArray(tools)) return tools;
  const result = cachedRedaction(engine, sessionKey, "tools", tools, () => {
    const next = redactToolSchemas(tools, engine, sessionKey);
    return next === tools ? { changed: false, value: void 0 } : { changed: true, value: next };
  });
  return result.changed ? result.value : tools;
}
function redactToolHistoryStable(history, engine, sessionKey) {
  if (!isPlainObject(history)) return history;
  const result = cachedRedaction(engine, sessionKey, "toolHistory", history, () => {
    const next = redactToolHistory(history, engine, sessionKey);
    return next === history ? { changed: false, value: void 0 } : { changed: true, value: next };
  });
  return result.changed ? result.value : history;
}
function redactSystemStable(system, engine, sessionKey) {
  const result = cachedRedaction(engine, sessionKey, "system", system, () => {
    const next = engine.redact(system, sessionKey);
    return next.changed ? { changed: true, value: next.text } : { changed: false, value: void 0 };
  });
  return result.changed && result.value !== void 0 ? result.value : system;
}
function redactRequest(options, engine, sessionKey = DEFAULT_SESSION_KEY) {
  if (!isPlainObject(options)) return options;
  engine.beginBatch();
  try {
    return redactRequestBody(options, engine, sessionKey);
  } finally {
    engine.endBatch();
  }
}
function redactRequestBody(options, engine, sessionKey) {
  let changed = false;
  const output = { ...options };
  if (typeof options.system === "string") {
    const system = redactSystemStable(options.system, engine, sessionKey);
    if (system !== options.system) {
      output.system = system;
      changed = true;
    }
  }
  if (Array.isArray(options.messages)) {
    let messagesChanged = false;
    const messages = options.messages.map((message) => {
      const next = redactMessageStable(message, engine, sessionKey);
      if (next !== message) messagesChanged = true;
      return next;
    });
    if (messagesChanged) {
      output.messages = messages;
      changed = true;
    }
  }
  if (Array.isArray(options.tools)) {
    const tools = redactToolsStable(options.tools, engine, sessionKey);
    if (tools !== options.tools) {
      output.tools = tools;
      changed = true;
    }
  }
  if (options.toolHistory !== void 0) {
    const toolHistory = redactToolHistoryStable(options.toolHistory, engine, sessionKey);
    if (toolHistory !== options.toolHistory) {
      output.toolHistory = toolHistory;
      changed = true;
    }
  }
  return changed ? output : options;
}
function findHoldIndex(buffer, engine) {
  return engine.tables.findHoldIndex(buffer);
}
function drainBuffer(buffer, engine, sessionKey, { json, flush }) {
  const hold = flush ? buffer.length : findHoldIndex(buffer, engine);
  const safe = buffer.slice(0, hold);
  return {
    text: json ? restoreJsonText(safe, engine, sessionKey) : engine.restore(safe, sessionKey),
    pending: buffer.slice(hold)
  };
}
function restoreBlock(block, engine, sessionKey) {
  if (!isPlainObject(block)) return block;
  if (typeof block.text === "string") {
    const text = engine.restore(block.text, sessionKey);
    return text === block.text ? block : { ...block, text };
  }
  if (block.type === "tool-call" && typeof block.arguments === "string") {
    const argumentsText = restoreJsonText(block.arguments, engine, sessionKey);
    return argumentsText === block.arguments ? block : { ...block, arguments: argumentsText };
  }
  if ((block.type === "image" || block.type === "file") && isPlainObject(block.attachment) && typeof block.attachment.name === "string") {
    const name = engine.restore(block.attachment.name, sessionKey);
    return name === block.attachment.name ? block : { ...block, attachment: { ...block.attachment, name } };
  }
  return block;
}
function getState(states, index, kind) {
  let state = states.get(index);
  if (state === void 0 || state.kind !== kind) {
    state = { kind, buffer: "", id: void 0, name: void 0 };
    states.set(index, state);
  }
  return state;
}
function deltaChunk(index, state, text, fallbackBlock) {
  if (state.kind === "text") return { type: "text-delta", index, text };
  if (state.kind === "reasoning") return { type: "reasoning-delta", index, text };
  const block = isPlainObject(fallbackBlock) && fallbackBlock.type === "tool-call" ? fallbackBlock : void 0;
  const id = block?.id ?? state.id;
  const name = block?.name ?? state.name;
  return {
    type: "tool-call-delta",
    index,
    ...id === void 0 ? {} : { id },
    ...name === void 0 ? {} : { name },
    argumentsDelta: text
  };
}
async function* restoreStream(source, engine, sessionKey = DEFAULT_SESSION_KEY) {
  const states = /* @__PURE__ */ new Map();
  for await (const chunk of source) {
    if (!isPlainObject(chunk)) {
      yield chunk;
      continue;
    }
    switch (chunk.type) {
      case "block-start": {
        if (typeof chunk.index === "number") states.delete(chunk.index);
        yield chunk;
        break;
      }
      case "text-delta":
      case "reasoning-delta": {
        if (typeof chunk.text !== "string" || typeof chunk.index !== "number") {
          yield chunk;
          break;
        }
        const kind = chunk.type === "reasoning-delta" ? "reasoning" : "text";
        const state = getState(states, chunk.index, kind);
        state.buffer += chunk.text;
        const drained = drainBuffer(state.buffer, engine, sessionKey, { json: false, flush: false });
        state.buffer = drained.pending;
        if (drained.text.length > 0) yield { ...chunk, text: drained.text };
        break;
      }
      case "tool-call-delta": {
        if (typeof chunk.argumentsDelta !== "string" || typeof chunk.index !== "number") {
          yield chunk;
          break;
        }
        const state = getState(states, chunk.index, "tool-call");
        if (chunk.id !== void 0) state.id = chunk.id;
        if (chunk.name !== void 0) state.name = chunk.name;
        state.buffer += chunk.argumentsDelta;
        const drained = drainBuffer(state.buffer, engine, sessionKey, { json: true, flush: false });
        state.buffer = drained.pending;
        if (drained.text.length > 0) yield { ...chunk, argumentsDelta: drained.text };
        break;
      }
      case "block-end": {
        if (typeof chunk.index === "number") {
          const state = states.get(chunk.index);
          if (state !== void 0) {
            const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === "tool-call", flush: true });
            if (drained.text.length > 0) yield deltaChunk(chunk.index, state, drained.text, chunk.block);
            states.delete(chunk.index);
          }
        }
        yield { ...chunk, block: restoreBlock(chunk.block, engine, sessionKey) };
        break;
      }
      case "finish": {
        for (const [index, state] of [...states.entries()]) {
          const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === "tool-call", flush: true });
          if (drained.text.length > 0) yield deltaChunk(index, state, drained.text);
        }
        states.clear();
        yield chunk;
        break;
      }
      default:
        yield chunk;
    }
  }
  for (const [index, state] of [...states.entries()]) {
    const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === "tool-call", flush: true });
    if (drained.text.length > 0) yield deltaChunk(index, state, drained.text);
  }
  states.clear();
}
const ADAPTER_ORIGINAL = /* @__PURE__ */ Symbol("dsh-filterer.adapter-original");
function observerKeywords(observer) {
  if (observer === void 0) return [];
  try {
    const keywords = observer.refusalKeywords?.();
    return Array.isArray(keywords) ? keywords : [];
  } catch {
    return [];
  }
}
function notifyRefusal(observer, options, sessionKey, detail) {
  if (detail === void 0) return;
  try {
    observer.onRefusal(options, sessionKey, detail);
  } catch {
  }
}
async function* observeRefusals(source, options, sessionKey, observer, keywords = []) {
  let notified = false;
  const notify = (detail) => {
    if (notified || detail === void 0) return;
    notified = true;
    notifyRefusal(observer, options, sessionKey, detail);
  };
  try {
    for await (const chunk of source) {
      notify(refusalDetailFromChunk(chunk, keywords));
      yield chunk;
    }
  } catch (error) {
    notify(refusalDetailFromError(error, keywords));
    throw error;
  }
}
function rawService(service) {
  return service?.[/* @__PURE__ */ Symbol.for("cordis.original")] ?? service;
}
function installLlmTransportProxy(ctx, getEngine, shouldFilter, sessionKeyOf = () => DEFAULT_SESSION_KEY, observer) {
  const raw = rawService(ctx.llm);
  const adapters = raw?.adapters;
  if (!raw || !(adapters instanceof Map)) {
    throw new Error("dsh-filterer: the mounted llm service has no adapter registry");
  }
  const wrappers = /* @__PURE__ */ new Map();
  const createStream = (run) => {
    return function stream(options) {
      if (isDiscoveryCall(options)) return run(options);
      const filtering = shouldFilter(options);
      let observing = false;
      if (observer !== void 0) {
        try {
          observing = observer.shouldObserve(options) === true;
        } catch {
          observing = false;
        }
      }
      if (!filtering && !observing) return run(options);
      const keywords = observing ? observerKeywords(observer) : [];
      if (filtering) {
        const engine = getEngine();
        const sessionKey2 = sessionKeyOf(options);
        let source2;
        try {
          source2 = restoreStream(run(redactRequest(options, engine, sessionKey2)), engine, sessionKey2);
        } catch (error) {
          notifyRefusal(observer, options, sessionKey2, refusalDetailFromError(error, keywords));
          throw error;
        }
        return observing ? observeRefusals(source2, options, sessionKey2, observer, keywords) : source2;
      }
      let sessionKey = DEFAULT_SESSION_KEY;
      try {
        sessionKey = sessionKeyOf(options);
      } catch {
      }
      let source;
      try {
        source = run(options);
      } catch (error) {
        notifyRefusal(observer, options, sessionKey, refusalDetailFromError(error, keywords));
        throw error;
      }
      return observeRefusals(source, options, sessionKey, observer, keywords);
    };
  };
  const wrapAdapter = (adapter) => {
    if (adapter === null || typeof adapter !== "object" && typeof adapter !== "function") return adapter;
    if (wrappers.has(adapter)) return adapter;
    const original = adapter[ADAPTER_ORIGINAL] ?? adapter;
    const wrappedStream = createStream((options) => original.stream(options));
    const wrappedPrepareCall = async function prepareCall(provider, model, signal) {
      const prepared = await original.prepareCall(provider, model, signal);
      if (!prepared || typeof prepared.stream !== "function") return prepared;
      return {
        ...prepared,
        stream: createStream((options) => prepared.stream(options))
      };
    };
    const proxy = new Proxy(original, {
      get(target, property) {
        if (property === ADAPTER_ORIGINAL) return original;
        if (property === "stream") return wrappedStream;
        if (property === "prepareCall") return wrappedPrepareCall;
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    wrappers.set(proxy, original);
    return proxy;
  };
  const wrapExisting = () => {
    for (const registration of adapters.values()) {
      if (!registration || typeof registration !== "object") continue;
      const adapter = registration.adapter;
      if (adapter === void 0 || adapter === null) continue;
      if (adapter[ADAPTER_ORIGINAL] !== void 0) continue;
      try {
        registration.adapter = wrapAdapter(adapter);
      } catch (error) {
        ctx.logger?.("dsh-filterer")?.warn?.(`could not wrap provider adapter: ${errorMessage(error)}`);
      }
    }
  };
  wrapExisting();
  const originalRegisterAdapter = raw.registerAdapter;
  const registerAdapter = function registerAdapter2(providers, adapter) {
    return originalRegisterAdapter.call(raw, providers, wrapAdapter(adapter));
  };
  raw.registerAdapter = registerAdapter;
  const onAdaptersUpdated = () => wrapExisting();
  const disposeListener = ctx.on?.("llm/adapters-updated", onAdaptersUpdated);
  return () => {
    if (typeof disposeListener === "function") disposeListener();
    if (raw.registerAdapter === registerAdapter) raw.registerAdapter = originalRegisterAdapter;
    for (const [proxy, original] of wrappers) {
      for (const registration of adapters.values()) {
        if (registration && registration.adapter === proxy) registration.adapter = original;
      }
    }
    wrappers.clear();
  };
}
export {
  installLlmTransportProxy,
  redactRequest,
  redactToolArguments,
  restoreJsonText,
  restoreStream
};
//# sourceMappingURL=network.js.map
