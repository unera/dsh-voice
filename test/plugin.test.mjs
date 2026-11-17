import assert from 'node:assert/strict'
import test from 'node:test'

import { annotateVoiceMessages, install, installLoop, voiceNotice } from '../index.mjs'

/** Minimal Host stand-in: records listeners and prompt sections, no framework. */
function stubHost () {
  const listeners = []
  const sections = []
  const state = {
    listeners,
    sections,
    on (event, listener, options) {
      listeners.push({ event, listener, options })
      return () => listeners.splice(0, listeners.length)
    },
    inject (deps, callback) {
      callback({ systemPrompt: { context: (section) => { sections.push(section); return () => {} } } })
    },
    logger: () => ({ warn: () => {} }),
  }
  return state
}

const preStep = (host) => host.listeners.find((entry) => entry.event === 'agent/pre-step')

test('a message the channel marked as spoken keeps its text and gets a notice beside it', () => {
  const messages = [{
    id: 'm1',
    role: 'user',
    content: [{ type: 'text', text: 'включи свет в коридоре' }],
    source: { kind: 'dsh-nodes', voice: true },
  }]

  const rewritten = annotateVoiceMessages(messages)

  assert.equal(rewritten.length, 2)
  assert.equal(rewritten[0], messages[0], 'the person\'s message travels as it is: same object, same text')
  assert.equal(rewritten[1].role, 'user')
  assert.equal(rewritten[1].source.kind, 'plugin:dsh-voice')
  assert.match(rewritten[1].content[0].text, /пришёл голосом/)
  // Nothing is read out of the text, so nothing is invented into the notice either: the
  // marker that used to carry options is gone, and the notice states no facts.
  assert.doesNotMatch(rewritten[1].content[0].text, /устройство/)
})

test('a marker written in the text is not a voice request any more', () => {
  // The transcript is no longer searched for a marker: an old-style block in someone's
  // text — quoted from a prompt, say — is their words, not the channel's.
  const messages = [{
    id: 'm1b',
    role: 'user',
    content: [{ type: 'text', text: '--- # voice device=pixel\nвключи свет в коридоре' }],
    source: { kind: 'user', rpcId: 'r1' },
  }]

  assert.equal(annotateVoiceMessages(messages), null)
})

test('an Android message marked in its source needs no marker in the text', () => {
  const messages = [{
    id: 'm2',
    role: 'user',
    content: [{ type: 'text', text: 'включи свет' }],
    source: { kind: 'dsh-nodes', voice: true },
  }]

  const rewritten = annotateVoiceMessages(messages)

  assert.equal(rewritten.length, 2)
  assert.equal(rewritten[0], messages[0], 'the transcript is not rewritten')
  assert.equal(rewritten[1].source.kind, 'plugin:dsh-voice')
})

test('text messages, assistant messages and other plugins are untouched', () => {
  const messages = [
    { id: 'a', role: 'user', content: [{ type: 'text', text: 'обычный текст' }], source: { kind: 'user' } },
    { id: 'b', role: 'assistant', content: [{ type: 'text', text: 'ответ' }] },
    { id: 'c', role: 'user', content: [{ type: 'text', text: 'служебка' }], source: { kind: 'plugin:dsh-im' } },
  ]

  assert.equal(annotateVoiceMessages(messages), null)
})

test('attachments travel with the message, next to the notice', () => {
  const messages = [{
    id: 'm3',
    role: 'user',
    content: [
      { type: 'text', text: 'посмотри на фото' },
      { type: 'image', attachment: 'img-1' },
    ],
    source: { kind: 'dsh-nodes', voice: true },
  }]

  const [spoken, notice] = annotateVoiceMessages(messages)
  assert.deepEqual(spoken.content, [
    { type: 'text', text: 'посмотри на фото' },
    { type: 'image', attachment: 'img-1' },
  ])
  assert.match(notice.content[0].text, /пришёл голосом/)
})

test('install registers the listener globally and the reply contract', async () => {
  const host = stubHost()
  install(host)

  const entry = preStep(host)
  assert.ok(entry, 'agent/pre-step listener must be registered')
  assert.deepEqual(entry.options, { global: true })

  const section = host.sections[0]
  assert.equal(section.name, 'dsh-voice:reply-contract')
  assert.equal(section.order, 119)
  // The format itself is described once, by the spoken-reply contract; this section used to
  // teach its own `# say` / `# screen` markers, and the model answered in the older one.
  assert.match(section.text, /тот же, что у любого озвучиваемого ответа/)
  assert.doesNotMatch(section.text, /--- # say/)
  assert.match(section.text, /не пересказывай вопрос/)
})

test('the listener rewrites an enter decision and passes anything else through', async () => {
  const host = stubHost()
  install(host)
  const { listener } = preStep(host)

  const messages = [{
    id: 'm5',
    role: 'user',
    content: [{ type: 'text', text: 'включи свет' }],
    source: { kind: 'dsh-nodes', voice: true },
  }]

  const entered = await listener({ agent: {} }, async () => ({ kind: 'enter', messages }))
  assert.equal(entered.kind, 'enter')
  assert.equal(entered.messages.length, 2)
  assert.equal(entered.messages[0], messages[0], 'the spoken message itself is not rewritten')

  const skipped = { kind: 'skip' }
  assert.equal(await listener({ agent: {} }, async () => skipped), skipped)
})

test('a broken message does not cost the turn', async () => {
  const host = stubHost()
  install(host)
  const { listener } = preStep(host)

  // The plugin reads the source and nothing else, so a message whose text cannot even be
  // built is a message it leaves alone — the decision goes through as the loop made it.
  const broken = {
    id: 'm6',
    role: 'user',
    get content () { throw new Error('exploded') },
    source: { kind: 'user' },
  }

  const decision = { kind: 'enter', messages: [broken] }
  const result = await listener({ agent: {} }, async () => decision)
  assert.equal(result, decision)
})

test('the notice names only the facts it was given', () => {
  assert.match(voiceNotice(null).content[0].text, /пришёл голосом\./)
  const withFacts = voiceNotice({ options: { device: 'pixel', speed: '1.2' } }).content[0].text
  assert.match(withFacts, /устройство: pixel/)
  assert.match(withFacts, /желаемый темп: 1\.2/)
})

/** Host stand-in for the voice loop: services by name, listeners, effects. */
function loopHost (services = {}) {
  const listeners = []
  const effects = []
  return {
    listeners,
    effects,
    services,
    get (name) { return services[name] ?? null },
    on (event, listener, options) {
      listeners.push({ event, listener, options })
      return () => {}
    },
    emit () {},
    effect (fn) { effects.push(fn) },
  }
}

/** A logger that keeps every line, so a test can read what a boot said. */
function linesLogger (lines) {
  return {
    info: (line) => lines.push(String(line)),
    warn: (line) => lines.push(`WARN ${line}`),
    debug: () => {},
  }
}

test('the loop starts with nodes alone, so a host without a synthesizer still talks', () => {
  const lines = []
  const host = loopHost({ nodes: { call: async () => ({ status: 'ok' }) } })

  const loop = installLoop(host, { logger: linesLogger(lines) })

  assert.ok(loop, 'the loop is up while synth=device needs no host service')
  const events = host.listeners.map((entry) => entry.event)
  for (const event of ['dsh-nodes/voice', 'dsh-nodes/voice-want', 'dsh-nodes/voice-warmup', 'dsh-nodes/bug-report', 'dsh-nodes/voice-new-session', 'session/event']) {
    assert.ok(events.includes(event), `${event} must be wired with nodes alone`)
  }
  assert.ok(lines.some((line) => line.startsWith('WARN') && line.includes('speech recognition is not installed')),
    'a missing recognizer is said in the log, not left implicit')
  loop.dispose()
})

test('without nodes the loop waits for the service and then starts', async () => {
  const host = loopHost({})
  const lines = []

  const waiting = installLoop(host, { logger: linesLogger(lines) })

  assert.equal(waiting, undefined, 'nothing to talk to yet')
  assert.ok(host.listeners.some((entry) => entry.event === 'internal/service' && entry.options?.global === true))
  assert.ok(!host.listeners.some((entry) => entry.event === 'dsh-nodes/voice'), 'no device listener before nodes')

  host.services.nodes = { call: async () => ({ status: 'ok' }) }
  const waiter = host.listeners.find((entry) => entry.event === 'internal/service')
  await waiter.listener()

  assert.ok(host.listeners.some((entry) => entry.event === 'dsh-nodes/voice'), 'the loop starts once nodes appears')
})

test('a prompt service that cannot be declared does not cost the marker listener', () => {
  const host = stubHost()
  host.inject = () => { throw new Error('systemPrompt is not a declared dependency') }

  const dispose = install(host, { logger: linesLogger([]) })

  assert.equal(typeof dispose, 'function')
  assert.ok(preStep(host), 'agent/pre-step is still registered')
})
