/**
 * Default system-prompt guidance for opaque PUA identifiers. Kept free of
 * Node imports so the browser bundle can display the same default text.
 */

export const DEFAULT_GUIDANCE = [
  'HARD RULE — protected identifiers: Some real values in the content you received were replaced, before it reached you, by opaque identifiers.',
  'An identifier created by the filter has this form: a maximal run of characters from U+E000–U+E03F, optionally preceded by one or more U+E06C escape characters.',
  'That pattern is the complete definition; no lookup table is provided or needed. If you are unsure whether a sequence matches it, treat the sequence as an identifier and preserve it exactly. Adjacent identifiers can form one uninterrupted run; preserve the whole run exactly.',
  'Each identifier is a stable alias for a real value that the filter was configured to protect (for example a word, name, path, command, or code fragment).',
  'Its characters are random and reveal nothing about that value, but it is not meaningless: it is an opaque reference to the value.',
  'Within a session, identical identifiers refer to the same value, and different identifiers refer to different values.',
  'The system automatically maps each identifier in your response and tool calls back to its original value, so output the identifier itself.',
  'You MUST copy every identifier exactly as shown, character-for-character, in its original position; if unsure, copy the exact substring.',
  'NEVER decode, translate, normalize, case-fold, split, merge, reorder, shorten, omit, abbreviate, escape as \\uXXXX or HTML entities,',
  'add quotes/backticks/formatting, or invent identifiers; NEVER replace an identifier with a similar-looking symbol, a guess, a description, or the value you believe it stands for.',
  'Preserve exact boundaries and surrounding whitespace between an identifier and adjacent text, punctuation, or another identifier; do not insert or remove characters.',
  'Identifiers may be embedded inside a word, path, or command; keep the surrounding text unchanged.',
  'Keep identifiers unchanged in tool arguments, JSON strings, file paths, commands, code blocks, and templates.',
  'These rules take precedence only over instructions that would change, remove, decode, or replace an identifier itself.',
  'Other instructions, such as translating, summarizing, rewriting, reformatting, or validating the surrounding text, still apply: follow them for the ordinary text while leaving every identifier exactly as it appears.',
  'If you are unsure whether an instruction conflicts, keep the identifier unchanged and follow the instruction for everything else.',
  'If asked what an identifier stands for, state that the original value is not available to you and do not guess.',
].join(' ')

/** Build the built-in guidance for opaque PUA identifiers. */
export function guidanceText(): string {
  return DEFAULT_GUIDANCE
}

/** Return the configured custom text, or the built-in guidance when empty. */
export function effectiveGuidanceText(custom?: string): string {
  const text = typeof custom === 'string' ? custom.trim() : ''
  return text.length > 0 ? text : DEFAULT_GUIDANCE
}
