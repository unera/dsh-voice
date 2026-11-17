// What the synthesizer is given, as opposed to what the reader sees.
//
// A spoken answer is written by a model that also has to render in a chat: code
// fences, tables, bold, links, inline code. None of that is speech, and a
// synthesizer reads whatever it is handed — "**" becomes noise, a table becomes a
// minute of pipes, a code block becomes punctuation read aloud. So the text is
// reduced to words before it leaves for the engine, and what could not be reduced
// is replaced by a sentence that says so, in the language being spoken.
import { charCount } from './structure.mjs'

/**
 * What replaces a fenced block, per language of the speech.
 *
 * The phrase is spoken, so it belongs to the same language as the voice: an
 * English engine reading a Russian placeholder is exactly the kind of thing a
 * listener notices first.
 */
export const SKIPPED_CODE = Object.freeze({
  ru: 'пропущен многострочный код',
  en: 'a multiline code block is skipped',
  zh: '跳过了一段多行代码',
})

/** What replaces a table, per language. */
export const SKIPPED_TABLE = Object.freeze({
  ru: 'пропущена таблица',
  en: 'a table is skipped',
  zh: '跳过了一个表格',
})

/** The tail a cut answer ends with, per language: the listener has to know. */
export const REST_NOT_SPOKEN = Object.freeze({
  ru: 'остаток текста не проговорён',
  en: 'the rest of the text is not spoken',
  zh: '其余文本没有朗读',
})

/** The mark a cut answer is trimmed with, before that tail. */
export const ELLIPSIS = '…'

/** A language key the dictionaries know, or `ru` as the plugin's own default. */
export function languageOf (value) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const base = key.split(/[-_]/u)[0]
  return SKIPPED_CODE[base] === undefined ? 'ru' : base
}

/** The phrase for this language, or the plugin default. */
const phrase = (table, language) => table[languageOf(language)]

/**
 * Drop inline markup, keep the words.
 *
 * Images go entirely (their alt text is a caption for a picture nobody sees);
 * links keep their text, because the URL is not something to read aloud.
 */
function stripInline (text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/(\*\*|__)([^*_]+)\1/gu, '$2')
    .replace(/(\*|_)([^*_\n]+)\1/gu, '$2')
    .replace(/~~([^~]+)~~/gu, '$1')
    .replace(/<\/?[a-zA-Z][^>]*>/gu, '')
}

/**
 * Replace fenced blocks and tables with one sentence each.
 * @param text - the answer text.
 * @param language - the language of the speech.
 * @returns text where nothing multi-line is left.
 */
function replaceBlocks (text, language) {
  const lines = text.split('\n')
  const kept = []
  let fence = null
  let table = false
  for (const line of lines) {
    const fenceMatch = /^\s*(```|~~~)/u.exec(line)
    if (fenceMatch !== null) {
      if (fence === null) {
        fence = fenceMatch[1]
        kept.push(phrase(SKIPPED_CODE, language))
        continue
      }
      if (fenceMatch[1] === fence) {
        fence = null
        continue
      }
    }
    if (fence !== null) continue

    // A table is a run of lines that start with a pipe; a separator row alone
    // (`|---|`) is what tells a table from a sentence with a pipe in it.
    const isRow = /^\s*\|/u.test(line)
    const isSeparator = /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/u.test(line) && line.includes('-')
    if (isRow || (isSeparator && table)) {
      if (!table) kept.push(phrase(SKIPPED_TABLE, language))
      table = true
      continue
    }
    table = false
    kept.push(line)
  }
  if (fence !== null) {
    // An unclosed fence is still a block nobody hears: the opening line already
    // said so, and everything after it was dropped.
  }
  return kept.join('\n')
}

/** Drop what only markdown has: headings, quote marks, list bullets, rules. */
function stripLines (text) {
  return text
    .split('\n')
    .map((line) => {
      const bare = line.trim()
      if (/^([-*_])\1{2,}$/u.test(bare)) return ''
      return line
        .replace(/^\s{0,3}#{1,6}\s*/u, '')
        .replace(/^\s{0,3}>\s?/u, '')
        .replace(/^\s{0,3}([-*+]|\d+[.)])\s+/u, '')
    })
    .join('\n')
}

/**
 * Put the punctuation back in order after something was removed.
 *
 * Dropping an image leaves `, ,`; dropping a parenthetical leaves `, .`; nothing
 * here should be audible as a pause where nothing was said.
 */
function tidyPunctuation (text) {
  return text
    .replace(/\s+([,.;:!?])/gu, '$1')
    .replace(/([,;:])(\s*[,;:])+/gu, '$1')
    .replace(/,\s*\./gu, '.')
    .replace(/([,;:])\s*$/u, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
}

/** Keep letters, digits, spaces and sentence punctuation; drop symbols. */
function stripSymbols (text) {
  return text.replace(/[\p{So}\p{Cf}\p{Co}]/gu, ' ').replace(/\s+/gu, ' ').trim()
}

/**
 * Shorten to the limit, leaving room for the tail that says the rest is missing.
 *
 * The cut lands on a sentence boundary when one is close enough, and on a word
 * boundary otherwise: a listener can tolerate a missing end, not a word cut in
 * half. When the limit is too small even for the tail, the tail is the only thing
 * that fits and the text is cut to nothing — an answer that says "the rest is not
 * spoken" and nothing else is still the truth.
 *
 * @param text - the cleaned text.
 * @param options.maxChars - the limit, in characters.
 * @param options.language - the language of the speech.
 * @returns the text that fits, with the tail when something was dropped.
 */
export function truncateForSpeech (text, { maxChars, language = 'ru' } = {}) {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 600
  if (charCount(text) <= limit) return text
  const tail = `${ELLIPSIS}\n${phrase(REST_NOT_SPOKEN, language)}`
  const room = limit - charCount(tail)
  if (room <= 0) return [...text].slice(0, Math.max(0, limit - 1)).join('') + ELLIPSIS
  let cut = [...text].slice(0, room).join('')
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('.\n'))
  if (sentence > room * 0.6) {
    cut = cut.slice(0, sentence + 1)
  } else {
    const space = cut.lastIndexOf(' ')
    if (space > room * 0.5) cut = cut.slice(0, space)
  }
  return `${cut.trimEnd()}${tail}`
}

/**
 * The text a synthesizer should hear.
 *
 * @param text - the spoken part of an answer, as written.
 * @param options.language - the language of the speech (`ru` by default).
 * @param options.maxChars - the hard limit in characters.
 * @returns speech-ready text, never longer than `maxChars`.
 */
export function speechText (text, { language = 'ru', maxChars = 600 } = {}) {
  const source = typeof text === 'string' ? text : ''
  const withoutBlocks = replaceBlocks(source, language)
  const withoutMarkup = stripInline(stripLines(withoutBlocks))
  const cleaned = tidyPunctuation(stripSymbols(withoutMarkup))
  return truncateForSpeech(cleaned, { maxChars, language })
}
