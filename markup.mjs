// Splitting a model's answer into the part that is spoken and the part that is read.
//
// The format is one document, and the whole chats use it:
//
//   ---
//   🔊 Свет включил, в коридоре горит.
//   ---
//   Датчик сработал в 21:14, лампа была выключена сорок минут.
//
// The speaker sign is what makes the first part speech: two rules alone are a markdown answer
// with a horizontal line in it. The parser lives in `structure.mjs`, next to the contract the
// model is given, so there is one reading of one format.
//
// The older `--- # say` / `--- # screen` blocks are gone on purpose. They were two formats for
// one thing, and a model handed two formats answers in whichever it read last — which is how a
// spoken turn kept arriving in the abandoned shape. Nothing writes them any more: a channel that
// received speech sets `source.voice`, and the marker never travels in the text.
import { parseVoiceDocument } from './structure.mjs'

/** The whole answer is one part: shown and, without a document, spoken as it is. */
function wholeAnswer (text) {
  const body = text.trim()
  return {
    speak: body,
    screen: body,
    parts: body ? [{ kind: null, role: null, first: true, text: body }] : [],
  }
}

/**
 * Split a model reply into the part that is spoken and the part that is read.
 *
 * @param text - the whole assistant message.
 * @returns `{ speak, screen, parts }`: the spoken text, the visible text, and the
 *   pieces the parse was made of.
 */
export function splitReply (text) {
  const source = typeof text === 'string' ? text : ''
  if (!source.trim()) return wholeAnswer(source)
  const document = parseVoiceDocument(source)
  // No document — no speech format. The answer is shown as written and, if the voice contour
  // needs something to say, it says the same text: a reply without the mark is not a reply the
  // model meant to be heard.
  if (!document.ok) return wholeAnswer(source)
  return {
    speak: document.spoken,
    screen: document.rest,
    parts: [
      { kind: 'spoken', role: 'speak', first: true, text: document.spoken },
      { kind: 'screen', role: 'screen', first: false, text: document.rest },
    ],
  }
}
