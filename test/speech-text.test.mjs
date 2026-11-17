// What the engine hears, as opposed to what the reader sees.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ELLIPSIS, REST_NOT_SPOKEN, SKIPPED_CODE, SKIPPED_TABLE, languageOf, speechText, truncateForSpeech,
} from '../speech-text.mjs'
import { charCount } from '../structure.mjs'

test('a fenced block is one sentence, in the language being spoken', () => {
  const source = 'Сначала код:\n\n```js\nconst a = 1\n```\n\nГотово.'
  assert.equal(speechText(source, { language: 'ru' }), `Сначала код: ${SKIPPED_CODE.ru} Готово.`)
  assert.match(speechText(source, { language: 'en' }), new RegExp(SKIPPED_CODE.en, 'u'))
  assert.match(speechText(source, { language: 'zh' }), new RegExp(SKIPPED_CODE.zh, 'u'))
  // A tilde fence is the same thing written another way.
  assert.match(speechText('~~~\nx\n~~~\nда', { language: 'ru' }), new RegExp(SKIPPED_CODE.ru, 'u'))
  // An unclosed fence says so once and drops the rest, which nobody would hear anyway.
  assert.equal(speechText('код:\n```\nsecret()', { language: 'ru' }), `код: ${SKIPPED_CODE.ru}`)
})

test('a table is one sentence, and a pipe in a sentence is not a table', () => {
  const table = 'Итог:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nВсё.'
  assert.equal(speechText(table, { language: 'ru' }), `Итог: ${SKIPPED_TABLE.ru} Всё.`)
  assert.equal(speechText('путь a|b не таблица', { language: 'ru' }), 'путь a|b не таблица')
})

test('inline markup is dropped, links keep their text, images go', () => {
  const source = '**Жирный**, *наклонный*, `код`, [ссылка](https://x.y), ![alt](img.png), ~~зачёркнутое~~.'
  assert.equal(speechText(source), 'Жирный, наклонный, код, ссылка, зачёркнутое.')
})

test('headings, quotes, bullets and rules are dropped, not read out', () => {
  const source = '## Заголовок\n> цитата\n- пункт\n---\nтекст'
  assert.equal(speechText(source), 'Заголовок цитата пункт текст')
})

test('symbols that are not words never reach the engine', () => {
  assert.equal(speechText('готово 🔊 ✅ 🚀 да'), 'готово да')
})

test('a long text is cut, and the cut says the rest is missing', () => {
  const long = 'Слово '.repeat(400)
  const cut = truncateForSpeech(long, { maxChars: 120, language: 'ru' })
  assert.equal(charCount(cut) <= 120, true, 'хвост входит в лимит')
  assert.equal(cut.endsWith(`${ELLIPSIS}\n${REST_NOT_SPOKEN.ru}`), true)
  assert.match(cut, /^Слово/u)
  // The language of the tail follows the voice, not the answer.
  assert.match(truncateForSpeech(long, { maxChars: 120, language: 'en' }), new RegExp(REST_NOT_SPOKEN.en, 'u'))
})

test('a limit too small for the tail still produces something true', () => {
  const cut = truncateForSpeech('а'.repeat(500), { maxChars: 10, language: 'ru' })
  assert.equal(charCount(cut) <= 10, true)
  assert.equal(cut.endsWith(ELLIPSIS), true)
})

test('the whole pipeline never exceeds the limit', () => {
  const source = `## Итог\n\n\`\`\`js\n${'x\n'.repeat(200)}\`\`\`\n\n| a | b |\n|---|---|\n\n${'Слово '.repeat(300)}`
  for (const limit of [40, 120, 600, 1000]) {
    const text = speechText(source, { maxChars: limit, language: 'ru' })
    assert.equal(charCount(text) <= limit, true, `лимит ${limit} соблюдён`)
  }
})

test('an answer of nothing but code and tables has no speech at all', () => {
  const source = '```js\nx\n```\n\n| a |\n|---|'
  const text = speechText(source)
  assert.equal(/[а-яa-z]/iu.test(text), true, 'осталось хотя бы «пропущено» — это и есть речь')
  assert.match(text, new RegExp(SKIPPED_CODE.ru, 'u'))
})

test('a language the dictionaries do not know falls back to the plugin default', () => {
  assert.equal(languageOf('ru-RU'), 'ru')
  assert.equal(languageOf('en'), 'en')
  assert.equal(languageOf('de'), 'ru')
  assert.equal(languageOf(undefined), 'ru')
})
