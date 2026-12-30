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
  // Content-inspection / moderation failure codes and wording, e.g.
  // `data_inspection_failed`, `DataInspectionFailed`, "content moderation
  // failed". The code may also arrive as the failure code on its own.
  /\b(?:data|content|input|output|prompt|text)[\s_.-]*(?:inspection|moderation|safety|audit)[\s_.-]*(?:fail(?:ed|ure)?|reject(?:ed|ion)?|block(?:ed|ing)?|flag(?:ged)?)\b/i,
  // "Input text data may contain inappropriate content." and equivalent
  // moderation wording from OpenAI-compatible providers.
  /\b(?:inappropriate|sensitive|unsafe|harmful|prohibited|offensive|illegal|unlawful|abusive|explicit)\s+(?:content|material|text|language|information|input|output)\b/i,
  // DeepSeek's content exemption error.
  /\bcontent[\s_.-]*(?:exists?[\s_.-]*)?risk\b/i,
  // Chinese moderation messages, e.g. Zhipu GLM's "检测到输入或生成内容可能包含
  // 不安全或敏感内容" or "内容安全审核未通过".
  /敏感(?:内容|信息|词|文本|输入|输出)|(?:内容|文本|输入|输出)(?:安全|审核|审查)|违规(?:内容|信息|文本|词)|安全风险|审核(?:未通过|不通过|失败)/,
  /\bpolicy[\s_.-]*(?:violation|violating|refusal)\b/i,
  /\b(?:violates?|violating)\b[^.\n]{0,60}\b(?:content|usage|safety|moderation)\b/i,
  /\b(?:blocked|flagged|rejected|refused|refusal)\b[^.\n]{0,80}\b(?:content|safety|moderation|policy|guidelines?)\b/i,
  /\b(?:content|safety|moderation|policy|guidelines?)\b[^.\n]{0,80}\b(?:blocked|flagged|rejected|refused|refusal|violation)\b/i,
  /\b(?:model|request|generation|prompt|response)\b[^.\n]{0,40}\brefused\b/i,
  /\brefused\s+to\s+(?:answer|respond|generate|complete|help)\b/i
];
function matchesExtraKeyword(value, extraKeywords) {
  if (typeof value !== "string" || value.length === 0 || extraKeywords === void 0 || extraKeywords.length === 0) return false;
  const text = value.toLowerCase();
  for (const keyword of extraKeywords) {
    if (typeof keyword !== "string") continue;
    const needle = keyword.trim().toLowerCase();
    if (needle.length > 0 && text.includes(needle)) return true;
  }
  return false;
}
function isContentSafetyRefusalMessage(message, extraKeywords) {
  if (typeof message !== "string") return false;
  const text = message.trim();
  if (text.length === 0) return false;
  if (matchesExtraKeyword(text, extraKeywords)) return true;
  if (/\b(?:ECONNREFUSED|connection\s+refused)\b/i.test(text)) return false;
  return REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
}
function refusalDetailFromReason(reason, extraKeywords) {
  if (!isPlainObject(reason)) return void 0;
  const kind = typeof reason.kind === "string" ? reason.kind : void 0;
  const failure = isPlainObject(reason.failure) ? reason.failure : void 0;
  const message = typeof failure?.message === "string" ? failure.message : void 0;
  const code = typeof failure?.code === "string" ? failure.code : void 0;
  if (kind === void 0 || kind === "error" || kind === "aborted") {
    if (isContentSafetyRefusalMessage(message, extraKeywords)) return message.trim();
    if (isContentSafetyRefusalMessage(code, extraKeywords)) return `${code}${message !== void 0 && message.length > 0 ? `: ${message}` : ""}`;
    return void 0;
  }
  if (isContentSafetyRefusalMessage(kind)) {
    return `${kind}${message !== void 0 && message.length > 0 ? `: ${message}` : ""}`;
  }
  return void 0;
}
function refusalDetailFromChunk(chunk, extraKeywords) {
  if (!isPlainObject(chunk) || chunk.type !== "finish") return void 0;
  return refusalDetailFromReason(chunk.reason, extraKeywords);
}
function refusalDetailFromError(error, extraKeywords) {
  if (error === null || error === void 0) return void 0;
  let message;
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else if (isPlainObject(error) && typeof error.message === "string") message = error.message;
  else message = String(error);
  const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : void 0;
  if (isContentSafetyRefusalMessage(message, extraKeywords)) return message.trim();
  if (isContentSafetyRefusalMessage(code, extraKeywords)) return `${code}: ${message.trim()}`;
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
