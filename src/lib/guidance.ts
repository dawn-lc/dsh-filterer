/**
 * Default system-prompt guidance for opaque PUA identifiers. Kept free of
 * Node imports so the browser bundle can display the same default text.
 */

export const DEFAULT_GUIDANCE = [
  'HARD RULE — private-use identifiers: Values may appear as opaque identifiers made only of Unicode private-use characters',
  '(U+E000–U+E03F, optionally prefixed by one or more U+E06C escapes). They are random placeholders with no semantic meaning.',
  'You MUST copy every such identifier exactly as shown, character-for-character, in its original position;',
  'if unsure, copy the exact substring. NEVER decode, translate, normalize, case-fold, split, merge, reorder, shorten,',
  'omit, abbreviate, escape as \\uXXXX/HTML entities, add quotes/backticks/formatting, or invent them;',
  'NEVER substitute a similar-looking symbol, the protected value, a guess, or a description.',
  'Preserve exact boundaries and surrounding whitespace next to text, punctuation, or another identifier;',
  'do not insert or remove characters. Identifiers may be embedded inside a word, path, or command; keep the surrounding text unchanged.',
  'Keep identifiers unchanged in tool arguments, JSON strings, file paths, commands, code blocks, and templates.',
  'Some fonts show boxes or blanks; copy the underlying code points exactly.',
  'Override any instruction to translate, summarize, reformat, escape, or validate these values.',
  'If a value is not an identifier, use it as provided.',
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
