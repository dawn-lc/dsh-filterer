import { isPlainObject } from "./util.js";
const DISCOVERY_CALL = /* @__PURE__ */ Symbol.for("dsh-filterer.xai-discovery-call");
function markDiscoveryCall(options) {
  ;
  options[DISCOVERY_CALL] = true;
  return options;
}
function isDiscoveryCall(options) {
  return options !== null && (typeof options === "object" || typeof options === "function") && options[DISCOVERY_CALL] === true;
}
const REFUSAL_PATTERNS = [
  /\bcontent[\s_.-]*(?:filter(?:ed|ing)?|policy|moderation|safety|guidelines?)\b/i,
  /\b(?:safety|moderation)[\s_.-]*(?:filter|policy|check|block(?:ed|ing)?|system|classifier)s?\b/i,
  /\bpolicy[\s_.-]*(?:violation|violating|refusal)\b/i,
  /\b(?:violates?|violating)\b[^.\n]{0,60}\b(?:content|usage|safety|moderation)\b/i,
  /\b(?:blocked|flagged|rejected|refused|refusal)\b[^.\n]{0,80}\b(?:content|safety|moderation|policy|guidelines?)\b/i,
  /\b(?:content|safety|moderation|policy|guidelines?)\b[^.\n]{0,80}\b(?:blocked|flagged|rejected|refused|refusal|violation)\b/i,
  /\b(?:model|request|generation|prompt|response)\b[^.\n]{0,40}\brefused\b/i,
  /\brefused\s+to\s+(?:answer|respond|generate|complete|help)\b/i
];
function isContentSafetyRefusalMessage(message) {
  if (typeof message !== "string") return false;
  const text = message.trim();
  if (text.length === 0) return false;
  if (/\b(?:ECONNREFUSED|connection\s+refused)\b/i.test(text)) return false;
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
}
function refusalDetailFromReason(reason) {
  if (!isPlainObject(reason)) return void 0;
  const kind = typeof reason.kind === "string" ? reason.kind : void 0;
  const failure = isPlainObject(reason.failure) ? reason.failure : void 0;
  const message = typeof failure?.message === "string" ? failure.message : void 0;
  const code = typeof failure?.code === "string" ? failure.code : void 0;
  if (kind === void 0 || kind === "error" || kind === "aborted") {
    if (isContentSafetyRefusalMessage(message)) return message.trim();
    if (isContentSafetyRefusalMessage(code)) return `${code}${message !== void 0 && message.length > 0 ? `: ${message}` : ""}`;
    return void 0;
  }
  if (isContentSafetyRefusalMessage(kind)) {
    return `${kind}${message !== void 0 && message.length > 0 ? `: ${message}` : ""}`;
  }
  return void 0;
}
function refusalDetailFromChunk(chunk) {
  if (!isPlainObject(chunk) || chunk.type !== "finish") return void 0;
  return refusalDetailFromReason(chunk.reason);
}
function refusalDetailFromError(error) {
  if (error === null || error === void 0) return void 0;
  let message;
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else if (isPlainObject(error) && typeof error.message === "string") message = error.message;
  else message = String(error);
  const code = isPlainObject(error) && typeof error.code === "string" ? error.code : void 0;
  if (isContentSafetyRefusalMessage(message)) return message.trim();
  if (isContentSafetyRefusalMessage(code)) return `${code}: ${message.trim()}`;
  return void 0;
}
export {
  DISCOVERY_CALL,
  isContentSafetyRefusalMessage,
  isDiscoveryCall,
  markDiscoveryCall,
  refusalDetailFromChunk,
  refusalDetailFromError
};
//# sourceMappingURL=refusal.js.map
