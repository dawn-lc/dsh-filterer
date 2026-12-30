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
  /\bpolicy[\s_.-]*(?:violation|violating|refusal)\b/i,
  /\b(?:violates?|violating)\b[^.\n]{0,60}\b(?:content|usage|safety|moderation)\b/i,
  /\b(?:blocked|flagged|rejected|refused|refusal)\b[^.\n]{0,80}\b(?:content|safety|moderation|policy|guidelines?)\b/i,
  /\b(?:content|safety|moderation|policy|guidelines?)\b[^.\n]{0,80}\b(?:blocked|flagged|rejected|refused|refusal|violation)\b/i,
  /\b(?:model|request|generation|prompt|response)\b[^.\n]{0,40}\brefused\b/i,
  /\brefused\s+to\s+(?:answer|respond|generate|complete|help)\b/i,
]

/** Whether an error/refusal message describes a content-safety refusal. */
export function isContentSafetyRefusalMessage(message: unknown): boolean {
  if (typeof message !== 'string') return false
  const text = message.trim()
  if (text.length === 0) return false
  if (/\b(?:ECONNREFUSED|connection\s+refused)\b/i.test(text)) return false
  return REFUSAL_PATTERNS.some(pattern => pattern.test(text))
}

function refusalDetailFromReason(reason: unknown): string | undefined {
  if (!isPlainObject(reason)) return undefined
  const kind = typeof reason.kind === 'string' ? reason.kind : undefined
  const failure = isPlainObject(reason.failure) ? reason.failure : undefined
  const message = typeof failure?.message === 'string' ? failure.message : undefined
  const code = typeof failure?.code === 'string' ? failure.code : undefined
  if (kind === undefined || kind === 'error' || kind === 'aborted') {
    if (isContentSafetyRefusalMessage(message)) return message!.trim()
    if (isContentSafetyRefusalMessage(code)) return `${code!}${message !== undefined && message.length > 0 ? `: ${message}` : ''}`
    return undefined
  }
  // A merge-extensible provider-specific finish reason (for example
  // `content-filter`) can name the refusal directly.
  if (isContentSafetyRefusalMessage(kind)) {
    return `${kind}${message !== undefined && message.length > 0 ? `: ${message}` : ''}`
  }
  return undefined
}

/** Detail text when a stream `finish` chunk reports a content-safety refusal. */
export function refusalDetailFromChunk(chunk: unknown): string | undefined {
  if (!isPlainObject(chunk) || chunk.type !== 'finish') return undefined
  return refusalDetailFromReason(chunk.reason)
}

/** Detail text when an adapter stream throws a content-safety refusal. */
export function refusalDetailFromError(error: unknown): string | undefined {
  if (error === null || error === undefined) return undefined
  let message: string
  if (error instanceof Error) message = error.message
  else if (typeof error === 'string') message = error
  else if (isPlainObject(error) && typeof error.message === 'string') message = error.message
  else message = String(error)
  const code = isPlainObject(error) && typeof error.code === 'string' ? error.code : undefined
  if (isContentSafetyRefusalMessage(message)) return message.trim()
  if (isContentSafetyRefusalMessage(code)) return `${code!}: ${message.trim()}`
  return undefined
}
