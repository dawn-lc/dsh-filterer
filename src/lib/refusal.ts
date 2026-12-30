/**
 * Content-safety refusal detection at the DSH stream-chunk boundary, plus the
 * marker that keeps the plugin's own Grok review call out of redaction and
 * refusal monitoring.
 *
 * DSH adapters normalise provider failures into `finish` chunks with
 * `reason.kind === 'error'`. For xAI's pi-ai adapter a Responses
 * `incomplete_details.reason: "content_filter"` becomes the failure message
 * `Response incomplete: content_filter`; a Chat Completions
 * `finish_reason: content_filter` becomes `Provider finish_reason:
 * content_filter`. Other adapters use equivalent provider wording, so this
 * module matches the wording rather than one adapter's exact string.
 *
 * Providers also reject a request before it starts streaming with a
 * content-inspection error. Alibaba DashScope, for example, answers HTTP 400
 * with `{"error":{"code":"data_inspection_failed","message":"Input text data
 * may contain inappropriate content."}}`; DSH turns that into a failure whose
 * message carries the response body and whose code is `INVALID_REQUEST`.
 * Those inspection codes and moderation phrases are matched as well.
 */
import { isPlainObject } from './util.js'

/** Marker placed on the plugin's internal Grok review request options. */
export const DISCOVERY_CALL = Symbol.for('dsh-filterer.xai-discovery-call')

/** Mark GenerateOptions as an internal discovery call (enumerable so spreads keep it). */
export function markDiscoveryCall<T extends object>(options: T): T {
  ;(options as Record<PropertyKey, unknown>)[DISCOVERY_CALL] = true
  return options
}

/** Whether GenerateOptions belongs to the internal Grok review call. */
export function isDiscoveryCall(options: unknown): boolean {
  return options !== null && (typeof options === 'object' || typeof options === 'function')
    && (options as Record<PropertyKey, unknown>)[DISCOVERY_CALL] === true
}

/**
 * Wording that identifies a content-safety refusal. Transport errors such as
 * `connection refused` or `ECONNREFUSED` are deliberately not matched.
 */
const REFUSAL_PATTERNS: readonly RegExp[] = [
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
  /\brefused\s+to\s+(?:answer|respond|generate|complete|help)\b/i,
]

function matchesExtraKeyword(value: unknown, extraKeywords: readonly string[] | undefined): boolean {
  if (typeof value !== 'string' || value.length === 0 || extraKeywords === undefined || extraKeywords.length === 0) return false
  const text = value.toLowerCase()
  for (const keyword of extraKeywords) {
    if (typeof keyword !== 'string') continue
    const needle = keyword.trim().toLowerCase()
    if (needle.length > 0 && text.includes(needle)) return true
  }
  return false
}

/**
 * Whether an error/refusal message describes a content-safety refusal.
 * User-supplied `extraKeywords` are matched first as case-insensitive
 * substrings, so they can also override the transport-error exclusion below.
 */
export function isContentSafetyRefusalMessage(message: unknown, extraKeywords?: readonly string[]): boolean {
  if (typeof message !== 'string') return false
  const text = message.trim()
  if (text.length === 0) return false
  if (matchesExtraKeyword(text, extraKeywords)) return true
  if (/\b(?:ECONNREFUSED|connection\s+refused)\b/i.test(text)) return false
  return REFUSAL_PATTERNS.some(pattern => pattern.test(text))
}

function refusalDetailFromReason(reason: unknown, extraKeywords?: readonly string[]): string | undefined {
  if (!isPlainObject(reason)) return undefined
  const kind = typeof reason.kind === 'string' ? reason.kind : undefined
  const failure = isPlainObject(reason.failure) ? reason.failure : undefined
  const message = typeof failure?.message === 'string' ? failure.message : undefined
  const code = typeof failure?.code === 'string' ? failure.code : undefined
  if (kind === undefined || kind === 'error' || kind === 'aborted') {
    if (isContentSafetyRefusalMessage(message, extraKeywords)) return message!.trim()
    if (isContentSafetyRefusalMessage(code, extraKeywords)) return `${code!}${message !== undefined && message.length > 0 ? `: ${message}` : ''}`
    return undefined
  }
  // A merge-extensible provider-specific finish reason (for example
  // `content-filter`) can name the refusal directly. Custom error keywords
  // do not apply here, so a normal `stop`/`length` kind never matches.
  if (isContentSafetyRefusalMessage(kind)) {
    return `${kind}${message !== undefined && message.length > 0 ? `: ${message}` : ''}`
  }
  return undefined
}

/** Detail text when a stream `finish` chunk reports a content-safety refusal. */
export function refusalDetailFromChunk(chunk: unknown, extraKeywords?: readonly string[]): string | undefined {
  if (!isPlainObject(chunk) || chunk.type !== 'finish') return undefined
  return refusalDetailFromReason(chunk.reason, extraKeywords)
}

/** Detail text when an adapter stream throws a content-safety refusal. */
export function refusalDetailFromError(error: unknown, extraKeywords?: readonly string[]): string | undefined {
  if (error === null || error === undefined) return undefined
  let message: string
  if (error instanceof Error) message = error.message
  else if (typeof error === 'string') message = error
  else if (isPlainObject(error) && typeof error.message === 'string') message = error.message
  else message = String(error)
  const code = error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  if (isContentSafetyRefusalMessage(message, extraKeywords)) return message.trim()
  if (isContentSafetyRefusalMessage(code, extraKeywords)) return `${code!}: ${message.trim()}`
  return undefined
}
