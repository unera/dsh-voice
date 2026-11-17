// The voice loop: what happens between "the person pressed talk" and "the phone answers".
//
// A device cannot push a recording by itself — the transfer endpoint accepts an answer to a
// `copyFromDevice` command, so the host has to ask. That inverts the obvious design: the
// phone says "I want to talk" (an event, no text, nothing delivered), and this side does
// the asking, transcribing, delivering and speaking back.
//
// Every outside world dependency is passed in, so the whole loop can be exercised on stubs:
// no device, no model, no speech service.
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'

import { splitReply } from './markup.mjs'
import { createTrace } from './trace.mjs'
import { toVoiceNote } from './audio.mjs'

/**
 * How long the device may take to hand over a recording, in seconds.
 *
 * A press means "I am talking now", so the take arrives within seconds. The
 * previous 45s was the whole command timeout: every exchange whose take had
 * already been consumed waited it out, and the phone's command queue piled up
 * behind it, so answers arrived three or four questions late.
 */
const RECORD_TIMEOUT_SECONDS = 12
/**
 * The real length of a file, in seconds, or null when it cannot be measured.
 *
 * Used only for the trace: a provider's idea of how long its audio is can be wrong, and
 * "the voice sounds slower than the card says" needs the length of the artefact itself.
 *
 * @param path - the media file.
 * @returns seconds, or null.
 */
async function durationOf (path) {
  try {
    const { execFile } = await import('node:child_process')
    const out = await new Promise((resolve, reject) => {
      execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path],
        { timeout: 5_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
    })
    const value = Number(String(out).trim())
    return Number.isFinite(value) ? Number(value.toFixed(2)) : null
  } catch {
    return null
  }
}

/**
 * How long the device may take to acknowledge `voice.answer` before the exchange gives up.
 *
 * The wait has to end — an unanswered command used to hold the node until the end of time — but
 * it must not be shorter than a slow device needs to download the OGG: the file is removed when
 * the wait is over, in the same `finally` that clears the `AUDIO_TTL_MS` guard, so this deadline
 * is the whole life of the answer file. Twenty seconds was enough for a good network and tight
 * for a bad one; a minute leaves room for a phone on 2G without holding the node long.
 */
const ANSWER_DEADLINE_MS = 60_000

/** Returned by {@link withDeadline} when the wait ran out. */
export const DEADLINE = Symbol('deadline')

/**
 * Await a promise, but not forever.
 *
 * `nodes.call` waits as long as the node says it may, and a node with no `default_timeout`
 * says nothing at all — so a device that is off the network holds the caller indefinitely.
 * The loser of the race is left to settle on its own; nothing here can cancel it.
 *
 * @param work - the pending call.
 * @param ms - how long to wait.
 * @returns the value, or {@link DEADLINE}.
 */
export async function withDeadline (work, ms) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** How long a synthesized file waits for the device to fetch it before it is litter. */
const AUDIO_TTL_MS = 120_000
/**
 * How long one exchange may wait for an answer before it is declared stuck.
 *
 * Without this a dropped turn held the device forever: the next press queued behind a wait that
 * nobody would ever end.
 */
const EXCHANGE_TIMEOUT_MS = 180_000
/**
 * What the device says when the deadline passes.
 *
 * The exchange is over either way, and a silent phone is read as a broken button rather than as a
 * slow model: the phrase names the reason and the one thing the person can do about it.
 */
const EXCHANGE_TIMEOUT_TEXT = 'Ответ не пришёл — слишком долго. Попробуйте короче.'
/** The language we ask the recognizer for, unless the host says otherwise. */
const DEFAULT_LANGUAGE = 'ru'
/**
 * Below this a recording is a button click, not speech.
 *
 * A 0.2-second take has almost no signal in it, and a recognizer asked to decode noise happily
 * answers in whatever language its model drifts to — that is how a cough became a Japanese
 * sentence and went into the session as the person's words.
 */
const MIN_SECONDS = 0.4
/**
 * Where `dsh-nodes` leaves an upload: `<cacheDir>/incoming/<any layout>/<id>.wav`.
 *
 * This tree belongs to that plugin, not to us: we read one file out of it, copy it into our own
 * `work/`, and remove the original at once. Nothing else here may be touched.
 */
const INCOMING_DIR = 'incoming'
/**
 * Where our own copy of a take lives: `<cacheDir>/work/<run>/<id>.wav`.
 *
 * Everything below this is ours — written by this loop, read by this loop, and removed by this
 * loop. No path checks are needed for a file we made ourselves.
 */
const WORK_DIR = 'work'
/** Where a synthesized answer waits for the device: `<cacheDir>/out/<run>/<id>.ogg`. */
const OUTPUT_DIR = 'out'
/**
 * How long one of our own files may stay on disk before a sweep removes it.
 *
 * A copy lives for the seconds between the copy and the recognition, so a file of this age is the
 * leftover of a crash in the middle of an exchange. An hour is far longer than any take or answer
 * lives here, and it is the same grace a rendered answer gets while the device fetches it.
 */
export const STALE_MS = 60 * 60 * 1000
/** The sweep runs once at boot and then once a day: nothing else has to hold the timer. */
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * A fresh identifier for one run of the loop: `<pid>-<six hex>`.
 *
 * The cache is shared by everything that starts with the same `cacheDir`, and before this a
 * restart found the previous process's takes under the very same `<node>` names, with no way to
 * tell whose they were. A run id in the path makes the question answerable and keeps the
 * directories of two processes apart — for reading, and for cleaning.
 *
 * The pid alone is not identity enough: the kernel reuses a number, so a directory left by a
 * process that had that number would look like this one's own. The random tail makes the pair
 * unique in practice; both parts stay short and safe as one path segment.
 *
 * @returns `<pid>-<6 hex>`.
 */
export function newRunId () {
  return `${process.pid}-${randomBytes(3).toString('hex')}`
}

/**
 * Read a run id from the config, and keep it usable as one path segment.
 *
 * The value becomes a directory name, so a separator, a `..` or an absolute path would decide
 * where the loop writes. Anything that is not a plain name character is replaced; a value that
 * carries nothing usable falls back to a fresh id, because a missing run must not become a shared
 * directory again.
 *
 * @param value - the configured run id, or anything else.
 * @returns the sanitised id, or a fresh one.
 */
export function resolveRunId (value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  // `.` and `..` are the two names a path segment may not be.
  if (!safe || /^\.+$/.test(safe)) return newRunId()
  return safe
}

/**
 * The same path with every symlink on the way resolved.
 *
 * A lexical `resolve` compares strings, and a symlink is a string that looks local while pointing
 * anywhere: `cache/incoming/A059P/link.wav -> /etc/shadow` passed a lexical check, and the
 * recognizer was handed the target's bytes. So the check has to ask the filesystem.
 *
 * A path that does not exist yet — a retry naming a file the device is about to write — is
 * resolved through its nearest existing ancestor, with the missing tail kept as written. A
 * failure that is not "no such file" (a symlink loop, a permission wall) is not resolvable at
 * all, and the caller refuses it.
 *
 * @param path - the path to resolve.
 * @returns the real path, or null when it cannot be resolved.
 */
function realPath (path) {
  try {
    return realpathSync(path)
  } catch {}
  let current = resolve(path)
  const tail = []
  for (;;) {
    const parent = dirname(current)
    if (parent === current) return null
    tail.unshift(basename(current))
    current = parent
    try {
      return join(realpathSync(current), ...tail)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null
    }
  }
}

/**
 * Is this path inside the directory `dsh-nodes` uploads into?
 *
 * A recording path arrives in an event, and the file is **removed** as soon as it has been
 * copied — so the boundary is the whole `incoming/` tree: that plugin's directory, and nothing
 * else may be read or unlinked. The cache root holds `sessions.json`, `out/` holds the answers
 * waiting for the device, and a symlink is a string that looks local while pointing anywhere.
 *
 * The layout below `incoming/` is not checked: `dsh-nodes` names the directory after the node
 * number, older code after the node name, and both are its own business. We only need to know
 * that the file is its file before we delete it.
 *
 * @param path - the path from the event.
 * @param cacheDir - the voice cache.
 * @returns true only for a path strictly under `<cacheDir>/incoming/`.
 */
export function insideIncoming (path, cacheDir) {
  if (typeof path !== 'string' || !path) return false
  return underReal(path, join(cacheDir, INCOMING_DIR))
}

/**
 * The copies of one run: `<cacheDir>/work/<run>`.
 *
 * This is our own directory, and the copy in it is our own file: nothing here is checked against
 * anything, and the only rule a file in it obeys is that it is removed once it has been read.
 *
 * @param cacheDir - the voice cache.
 * @param runId - the run.
 * @returns the run's work directory.
 */
export function workDir (cacheDir, runId) {
  return join(cacheDir, WORK_DIR, runId)
}

/**
 * The same test on two paths that are already resolved: one `realPath` per side, not two.
 *
 * @param target - an already resolved path.
 * @param base - an already resolved directory.
 * @returns true only for a real path strictly under the real root.
 */
function underResolved (target, base) {
  if (!target || !base) return false
  return target.startsWith(base + sep)
}

/**
 * Is this path strictly under that directory, with symlinks resolved on both sides?
 *
 * @param path - the path from an event.
 * @param root - the directory it has to be inside.
 * @returns true only for a real path strictly under the real root.
 */
function underReal (path, root) {
  return underResolved(realPath(path), realPath(root))
}

/**
 * The rendered answers of one run: `<cacheDir>/out/<run>`.
 *
 * @param cacheDir - the voice cache.
 * @param runId - the run.
 * @returns the run's output directory.
 */
export function runOutputDir (cacheDir, runId) {
  return join(cacheDir, OUTPUT_DIR, runId)
}

/**
 * Everything a directory holds, with the type the cleanup rules need.
 *
 * `lstat`, not `stat`: a symlink is an entry of this directory, and neither its target's age nor
 * its target's type may decide whether the link is removed.
 *
 * @param dir - the directory to read.
 * @returns one entry per name: `{path, name, isDirectory, mtimeMs}`; empty for a missing directory.
 */
function entriesIn (dir) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  const entries = []
  for (const name of names) {
    const path = join(dir, name)
    try {
      const stat = lstatSync(path)
      entries.push({ path, name, isDirectory: stat.isDirectory(), mtimeMs: stat.mtimeMs })
    } catch {}
  }
  return entries
}

/**
 * The mtime of a directory, or infinity when it cannot be read.
 *
 * Infinity keeps an unreadable directory: a failed `stat` is not evidence of age.
 *
 * @param path - the directory.
 * @returns its mtime in milliseconds.
 */
function mtimeOf (path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * Remove the files of one tree that are older than the window, and the directories they empty.
 *
 * The age that decides is the file's own. A copy is written into `<run>/` and `<run>/` is not
 * touched by that, so a run directory that looks hours old may still hold a file written a minute
 * ago — a decision made at directory level would throw away live work.
 *
 * An empty directory goes only when it is old itself or when this pass has just emptied it: a
 * directory created a second ago may be about to receive its first file.
 *
 * @param dir - the directory to sweep.
 * @param ctx - `now`, `maxAgeMs` and the `remove` callback.
 * @returns true when the directory itself is now empty and may be removed.
 */
function sweepTree (dir, ctx) {
  let emptied = false
  for (const entry of entriesIn(dir)) {
    if (entry.isDirectory) {
      if (!sweepTree(entry.path, ctx)) continue
      ctx.remove(entry.path)
      emptied = true
      continue
    }
    if (ctx.now - entry.mtimeMs <= ctx.maxAgeMs) continue
    ctx.remove(entry.path)
    emptied = true
  }
  if (entriesIn(dir).length > 0) return false
  return emptied || ctx.now - mtimeOf(dir) > ctx.maxAgeMs
}

/**
 * Remove our own leftovers older than the window, at boot and then once a day.
 *
 * Only the two trees this plugin writes are swept: `work/` holds the copies of takes, `out/` holds
 * the rendered answers waiting for the device. Every file in them is ours, so age alone decides,
 * and nothing below `incoming/` is touched — that tree belongs to `dsh-nodes`.
 *
 * A copy is removed as soon as it has been read, and an answer as soon as the device takes it, so
 * a file of an hour is the leftover of a crash in the middle of an exchange. That is the whole
 * insurance policy: there is no retention window and nothing is kept on purpose.
 *
 * @param cacheDir - the voice cache.
 * @param options - `now`, `maxAgeMs` and `log`, for tests and a quiet failure.
 * @returns the removed paths.
 */
export function sweepLeftovers (cacheDir, { now = Date.now(), maxAgeMs = STALE_MS, log = null } = {}) {
  const removed = []
  const remove = (path) => {
    try {
      rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch (error) {
      log?.warn?.('[dsh-voice] could not remove a stale file:', error?.message ?? error)
    }
  }
  const ctx = { now, maxAgeMs, remove }
  for (const root of [join(cacheDir, WORK_DIR), join(cacheDir, OUTPUT_DIR)]) {
    for (const entry of entriesIn(root)) {
      // A stray file directly under `work/` or `out/`: the same age rule, one level less.
      if (!entry.isDirectory) {
        if (now - entry.mtimeMs > maxAgeMs) remove(entry.path)
        continue
      }
      if (sweepTree(entry.path, ctx)) remove(entry.path)
    }
  }
  return removed
}

/**
 * Quote one path for a POSIX shell.
 *
 * `JSON.stringify` is not shell quoting: it escapes for JSON, and a path containing `$(…)` or a
 * backtick would still be executed by `sh -c`.
 *
 * @param value - the path to quote.
 * @returns the path inside single quotes, safe to paste into a command.
 */
export function shellQuote (value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** How often one node may warm the model up: entering and leaving a screen is not a reason. */
const WARMUP_DEBOUNCE_MS = 60_000
/** What we say when the recording produced no words. */
const NOT_HEARD = 'Не расслышал, повтори пожалуйста.'
/**
 * What we say when there is no recognizer at all.
 *
 * Without it nothing can be transcribed, so the press cannot be answered — but it must be said:
 * a press that ends in silence is indistinguishable from a broken button.
 */
const NO_TRANSCRIBER = 'Не могу распознать речь: на хосте нет сервиса распознавания.'
/** What we say when the device could not even start a recording. */
const RECORD_REFUSED = 'Не смог начать запись'

/**
 * Turn a refused `voice.record` into one short sentence for the person.
 *
 * A timeout is the expected case and keeps its own wording; everything else — permission, a
 * cancelled take, a `status: ok` without a path, a rejected call — names the reason it carried.
 *
 * @param record - the answer of `voice.record`, or the failure the call produced.
 * @returns a sentence to speak on the device.
 */
export function refusalText (record) {
  if (record?.code === 'voice_timeout') return 'Не услышал попробуй ещё раз.'
  const raw = String(record?.message ?? record?.code ?? record?.status ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.。]+$/, '')
  // `status: ok` without a path names no reason at all: it is said like one.
  const reason = !raw || raw === 'ok' || raw === 'failed' ? 'устройство не отдало запись' : raw
  return `${RECORD_REFUSED}: ${reason.slice(0, 120)}.`
}

/** File that remembers which session a node talks to, next to the recordings. */
const BINDINGS_FILE = 'sessions.json'

/**
 * Read the node → session bindings.
 *
 * A missing or broken file is not an error: the loop then creates a session on
 * the next take, which is exactly what a fresh install does anyway.
 *
 * @param cacheDir - directory shared with the recordings.
 * @param log - logger for a file that could not be parsed.
 * @returns a map of node name to session id.
 */
export function loadBindings (cacheDir, log = console) {
  const file = join(cacheDir, BINDINGS_FILE)
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return new Map(Object.entries(parsed).filter(([, value]) => typeof value === 'string' && value))
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') log.warn?.('[dsh-voice] bindings file is unusable, starting empty:', error?.message ?? error)
  }
  return new Map()
}

/**
 * Write the bindings back; the directory is created when it is missing.
 *
 * @param cacheDir - directory shared with the recordings.
 * @param bindings - the map to persist.
 * @param log - logger for a write that failed.
 */
export function saveBindings (cacheDir, bindings, log = console) {
  try {
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(join(cacheDir, BINDINGS_FILE), JSON.stringify(Object.fromEntries(bindings), null, 2))
  } catch (error) {
    log.warn?.('[dsh-voice] could not save bindings:', error?.message ?? error)
  }
}

/**
 * The tool calls this assistant message asks for, in order.
 *
 * `assistantTextOf` deliberately ignores them (a message of calls says nothing out loud), but the
 * screen needs exactly them: while the model works, the only honest thing to show is which tool is
 * running.
 *
 * @param event - one session event.
 * @returns tool names, possibly an empty list.
 */
export function toolCallNamesOf (event) {
  if (event?.type !== 'assistant/message') return []
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block?.type === 'tool-call')
    .map((block) => String(block.name ?? block.toolName ?? '').trim())
    .filter(Boolean)
}

/** Read the text out of one assistant message event, or null when it carries none. */
export function assistantTextOf (event) {
  if (event?.type !== 'assistant/message') return null
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return null
  const text = content
    .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n')
    .trim()
  // A message that is only tool calls says nothing out loud.
  if (!text || content.some((block) => block?.type === 'tool-call')) return null
  return text ? { turn: event.data?.turn ?? null, text } : null
}

/**
 * Build the loop.
 *
 * @param deps - everything the loop touches, so a test can replace all of it.
 * @param deps.nodes - the `nodes` service: `call(node, api, method, data, options)`.
 * @param deps.speechToText - the recognition service, or null when it is not installed.
 * @param deps.textToSpeech - the synthesis service; optional.
 * @param deps.serviceFor - the Host's lazy getter: `(name) => service | null`. When given, it is
 *   what every optional service read goes through, so a plugin that registers after this one is
 *   still found and a missing one degrades instead of stopping the loop.
 * @param deps.sessions - the session service (`flush`).
 * @param deps.sessionController - resolves and creates sessions.
 * @param {string} deps.cacheDir - the voice cache: `incoming/` from `dsh-nodes`, `work/` for our
 *   copies, `out/` for the answers, `sessions.json` for the bindings.
 * @param {object} [deps.log] - `{info, warn, debug}`; console-like.
 * @param {Function} [deps.createUserMessage] - DSH message constructor, for `source`.
 * @param {Function} [deps.on] - subscription for session events.
 * @param {number} [deps.warmupDebounceMs] - how long one node's warmup holds; a test value.
 * @param {string} [deps.runId] - the name of this process inside the cache; a fresh
 *   `<pid>-<6 hex>` when it is not given.
 * @returns `{ handle, handleUpload, observeSessionEvent, runId, work, dispose }`
 */
export function createVoiceLoop ({
  nodes,
  speechToText = null,
  textToSpeech = null,
  serviceFor = null,
  sessions = null,
  sessionController = null,
  cacheDir,
  log = console,
  createUserMessage = null,
  // Who is talking: the assistants service names the persona for a session. Optional — a Host
  // without that plugin simply shows no name.
  assistants = null,
  on = null,
  emit = null,
  exchangeTimeoutMs = EXCHANGE_TIMEOUT_MS,
  language = DEFAULT_LANGUAGE,
  minSeconds = MIN_SECONDS,
  warmupDebounceMs = WARMUP_DEBOUNCE_MS,
  // The directory this process owns inside the cache. Left out, a fresh one is made here; a test
  // (or a host that wants a stable name) may pass its own.
  runId = null,
}) {
  /**
   * A service, read at the moment it is needed.
   *
   * The synthesizer may legitimately be absent (`synth=device` is the default) or may register
   * after this plugin: reading it once at build time was how a host with nodes and recognition
   * lost the whole loop over an optional service.
   */
  const stt = () => (typeof serviceFor === 'function' ? serviceFor('speechToText') : speechToText)
  const tts = () => (typeof serviceFor === 'function' ? serviceFor('textToSpeech') : textToSpeech)

  /**
   * The name of this process inside the cache: decided once, at build time.
   *
   * Everything the loop writes goes under it (`work/<run>/` and `out/<run>/`), so the files of one
   * run are never confusable with those of another, and a copy of a take is ours from the moment
   * it is written.
   */
  const run = resolveRunId(runId)
  /** One entry per node that is currently being talked to. */
  const active = new Map()
  /** node → session id, kept across exchanges and restarts (`sessions.json`). */
  const bindings = loadBindings(cacheDir, log)
  /** Serialise binding writes: two exchanges may finish at once. */
  let saving = Promise.resolve()
  /** session id → { node, mode } for the turns whose answer must be spoken. */
  const awaiting = new Map()
  /** assistant text collected for the turn being awaited, keyed by session id. */
  const drafts = new Map()
  const disposers = []

  function stopWatching () {
    while (disposers.length) {
      const dispose = disposers.pop()
      try {
        dispose?.()
      } catch {}
    }
  }

  /** Where a synthesized answer waits for the device to fetch it: `<cacheDir>/out/<run>`. */
  const answersDir = runOutputDir(cacheDir, run)

  /** When each node last warmed the synthesizer up, for the debounce. */
  const warmups = new Map()

  /**
   * Show one line on the device screen.
   *
   * This is a side command: it never joins the exchange queue, and its failure never costs the
   * answer. A phone whose screen is off, a build without `voice.chat`, a full queue — all of it is
   * a log line, and the turn goes on.
   *
   * @param args - node, role, text, the exchange id, and the trace to stamp.
   */
  function pushChat ({ node, role, text, speak = null, id = null, trace = null, say = null, audio = null, who = null, degraded = null }) {
    const body = String(text ?? '').trim()
    if (!body) return
    const stage = role === 'user' ? 'chat-user' : 'chat-assistant'
    try {
      const pending = nodes.call(node, 'voice', 'chat', {
        role,
        text: body,
        ...speak === null ? {} : { speak: String(speak) },
        ...id ? { id } : {},
        ...typeof say === 'boolean' ? { say } : {},
        ...audio ? { audio } : {},
        // The screen draws the assistant's name and icon beside the line.
        ...role === 'assistant' && who?.name ? { who } : {},
        ...degraded ? { degraded } : {},
      })
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => log.warn?.('[dsh-voice] the screen did not take the line:', error?.message ?? error))
      }
    } catch (error) {
      log.warn?.('[dsh-voice] the screen did not take the line:', error?.message ?? error)
    }
    // Two sizes side by side: a short `speak` next to a long `text` is normal (the screen shows
    // details), a `speak` that does not come from the model's words is what this stage exposes.
    trace?.mark(stage, role === 'assistant' ? { speakChars: String(speak ?? '').length, textChars: body.length } : {})
  }

  /**
   * The assistant's name for this session, asked at most once per exchange.
   *
   * @param sessionId - the session whose persona to read.
   * @returns `{name, icon}` or null when nobody is assigned or the service is absent.
   */
  function whoFor (sessionId) {
    if (!assistants?.personaOf || !sessionId) return null
    try {
      const persona = assistants.personaOf(sessionId)?.assistant
      if (!persona?.name) return null
      return persona.icon ? { name: persona.name, icon: persona.icon } : { name: persona.name }
    } catch (error) {
      log.warn?.('[dsh-voice] could not read the assistant name:', error?.message ?? error)
      return null
    }
  }

  /** Everything that has to disappear after one exchange. */
  function cleanup (paths) {
    for (const path of paths) {
      try {
        rmSync(path, { force: true })
      } catch {}
    }
  }

  /**
   * Take a copy of a recording that arrived from another plugin, and give up the original.
   *
   * The source belongs to `dsh-nodes`: it is read exactly once, here, and removed as soon as the
   * copy exists — not after recognition, not when the exchange ends. A crash anywhere later must
   * not leave the other plugin's file on disk forever, and answering "was it copied?" is the only
   * question the original can still help with.
   *
   * The copy is ours: `work/<run>/<id>.wav`, no checks, removed once it has been read.
   *
   * @param source - the path from the event, already known to be inside `incoming/`.
   * @param name - the exchange id, made safe as one path segment.
   * @returns the copy's path, or null when it could not be written.
   */
  function takeCopy (source, name) {
    const dir = workDir(cacheDir, run)
    const safe = String(name ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || `take-${Date.now()}`
    const target = join(dir, `${safe}.wav`)
    try {
      mkdirSync(dir, { recursive: true })
      copyFileSync(source, target)
    } catch (error) {
      log.warn?.('[dsh-voice] could not copy the recording:', { path: source, error: `${error?.message ?? error}` })
      return null
    }
    // The copy exists, so the responsibility has moved: the source goes now.
    cleanup([source])
    return target
  }

  // What an earlier process left in `work/` or `out/` is litter, but only once it is old enough
  // that no live exchange and no half-finished download can still be using it. The directory of
  // this run is made after the sweep, so its own age is never in question.
  const sweep = () => {
    try {
      const removed = sweepLeftovers(cacheDir, { log })
      if (removed.length > 0) log.info?.('[dsh-voice] removed what an earlier run left', { count: removed.length, run })
    } catch (error) {
      log.warn?.('[dsh-voice] the leftover sweep failed:', error?.message ?? error)
    }
  }
  sweep()
  // The boot sweep is enough for a crash that happened while this process was down; the timer is
  // the insurance policy for a process that lives for weeks. It is unref'd, so it never keeps a
  // process alive on its own.
  const sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS)
  if (typeof sweepTimer?.unref === 'function') sweepTimer.unref()

  // Created before the first exchange and before any timer: a copy is written here at any moment,
  // and an empty directory is cheaper to explain than a missing one.
  try {
    mkdirSync(workDir(cacheDir, run), { recursive: true })
  } catch (error) {
    log.warn?.('[dsh-voice] could not create the work directory:', error?.message ?? error)
  }

  /** Say something short on the device through its own engine, best effort. */
  async function say (node, text) {
    // A device that cannot be reached must not turn a report into a crash: the caller is already
    // in the middle of telling the person what went wrong.
    try {
      const answer = await nodes.call(node, 'voice', 'say', { text })
      if (answer?.status !== 'ok') log.warn?.('[dsh-voice] the device did not speak:', answer?.message ?? answer?.code)
      return answer
    } catch (error) {
      log.warn?.('[dsh-voice] the device did not speak:', error?.message ?? error)
      return null
    }
  }

  /** Ask the device how much of the words it heard. */
  async function transcribe (audioPath, trace = null) {
    const recognizer = stt()
    if (!recognizer) throw Object.assign(new Error('speech recognition is not installed'), { code: 'no_speech' })
    const audio = readFileSync(audioPath)
    // The language is named, not inherited: a Host default of `auto` lets a short noisy take drift
    // into any language the model likes, and the person's words are then translated by accident.
    let spec = null
    try {
      spec = recognizer.resolve({ audio, language })
    } catch (error) {
      // A provider that does not take this language is not an emergency: say so and let the
      // service pick its own default rather than losing the recording.
      log.warn?.('[dsh-voice] the recognizer does not take the configured language:', error?.message ?? error)
      spec = recognizer.resolve({ audio })
    }
    trace?.mark('stt-request', { provider: spec?.provider?.info?.id ?? 'default', language })
    return await recognizer.transcribe(spec, new AbortController().signal)
  }

  /**
   * Deliver the transcript as a user message whose source says it came from a voice.
   *
   * Same shape dsh-nodes uses for device events: the model gets a `kind` it can trust, and
   * `voice: true` is what the pre-step annotation and any future dispatcher read.
   */
  async function deliver ({ sessionId, text, node, mode }) {
    const resolved = await sessionController.resolveAgent(sessionId)
    if (!resolved || resolved.error || !resolved.agent) {
      throw new Error(`сессия ${sessionId} недоступна: ${resolved?.error?.message ?? 'не найдена'}`)
    }
    const built = typeof createUserMessage === 'function'
      ? createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'dsh-nodes', voice: true, device: node, mode },
      })
      : null
    // The constructor may be unavailable (or not loaded yet); the hand-built message keeps the
    // same `source`, which is the only part the rest of the Host reads.
    const message = built ?? {
      id: `voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-nodes', voice: true, device: node, mode },
    }
    resolved.agent.followup(message)
    Promise.resolve(sessions?.flush?.(resolved.agent.session)).catch(() => {})
    return resolved.agent
  }

  /**
   * Tell the Host who is talking and through what, before the Session exists.
   *
   * `dsh-assistants` keeps the pairing of a session with its transport, bot and
   * chat from this very event: without it a voice session is `unknown`, so rules
   * like "transport=telegram -> user UNera" never match it and only the defaults
   * apply — the assistant was attached, the person was not.
   *
   * The device id goes into `botId` on purpose: rules can then name one phone and
   * leave the others alone.
   *
   * @param sessionId - the id the session is about to be created with.
   * @param node - the node id, the same number the admin calls a device.
   * @param nodeName - the human name of that device.
   */
  function announceBinding (sessionId, node, nodeName) {
    if (typeof emit !== 'function') return
    try {
      emit('dsh-im/session-pre-bind', Object.freeze({
        sessionId,
        transport: 'nodes',
        channel: 'nodes',
        botId: `nodes_${node}`,
        conversationKey: `nodes:${node}`,
        chatType: 'direct',
        chatId: String(node),
        threadId: null,
        senderId: null,
        senderName: nodeName ?? null,
      }))
    } catch (error) {
      log.warn?.('[dsh-voice] could not announce the binding:', error?.message ?? error)
    }
  }

  /** Which session this node talks to: the one it was told, the bound one, or a new one. */
  async function sessionFor (nodeName, requested, nodeId = null) {
    if (requested) {
      bind(nodeName, requested)
      return requested
    }
    const bound = bindings.get(nodeName)
    if (bound) return bound
    if (!sessionController?.create) throw new Error('нет сессии для голоса и нечем создать новую')
    const sessionId = `session-${randomUUID()}`
    // The announcement comes first and names the id the session will have: the
    // Host resolves identity synchronously while the prompt is assembled, so a
    // binding written afterwards would be too late for the first turn.
    announceBinding(sessionId, nodeId, nodeName)
    const created = await sessionController.create({ sessionId })
    if (!created?.sessionId) throw new Error('не удалось создать сессию под голос')
    log.info?.('[dsh-voice] created a session for voice', { session: created.sessionId, node: nodeName })
    bind(nodeName, created.sessionId)
    return created.sessionId
  }

  /** Remember that this node talks to this session, now and after a restart. */
  function bind (nodeName, sessionId) {
    if (!nodeName || !sessionId) return
    if (bindings.get(nodeName) === sessionId) return
    bindings.set(nodeName, sessionId)
    saving = saving.then(() => saveBindings(cacheDir, bindings, log)).catch(() => {})
  }

  /**
   * One full exchange: ask for a recording, transcribe, deliver, wait, speak.
   *
   * Two presses are two exchanges, running side by side and in no promised order: the queue that
   * used to serialise them is gone on purpose. A person who presses twice gets two answers, or
   * one, or none — whichever the model manages — and never waits behind a turn that is stuck.
   *
   * @param want - `{node, nodeName, mode, sessionId}` from the device event.
   * @returns a short outcome for the caller (and for the log).
   */
  async function handle (want) {
    const nodeName = want?.nodeName ?? String(want?.node ?? '')
    try {
      return await exchange(want, nodeName)
    } catch (error) {
      log.warn?.('[dsh-voice] voice exchange failed:', error?.message ?? error)
      return { status: 'failed' }
    }
  }

  /**
   * Ask one node for something, and never let the call itself throw.
   *
   * A rejected `voice.record` or `copyFromDevice` used to travel to the outer catch, where it
   * became a single warning line: the person pressed, heard nothing, and had no way to know why.
   *
   * @param node - the node to call.
   * @param api - the node API number.
   * @param method - the method name.
   * @param data - its arguments.
   * @returns the answer, or a failure shaped like one.
   */
  async function callNode (node, api, method, data) {
    try {
      return await nodes.call(node, api, method, data)
    } catch (error) {
      return { status: 'failed', code: 'rejected', message: String(error?.message ?? error) }
    }
  }

  /**
   * Run one exchange on the pull path.
   *
   * @param want - the device event that asked for it.
   * @param nodeName - the node to talk to.
   * @returns a short outcome for the log.
   */
  async function exchange (want, nodeName) {
    const trace = createTrace({ id: `pull-${nodeName}-${Date.now()}`, node: nodeName, log })
    trace.mark('received')
    active.set(nodeName, { sessionId: want?.sessionId ?? bindings.get(nodeName) ?? null })
    mkdirSync(cacheDir, { recursive: true })
    const record = await callNode(nodeName, 'voice', 'record', {
      mode: want?.mode ?? 'ptt',
      maxSeconds: 30,
      timeout: RECORD_TIMEOUT_SECONDS,
    })
    if (record?.status !== 'ok' || !record?.payload?.path) {
      releaseNode(nodeName)
      log.info?.('[dsh-voice] no recording', { node: nodeName, code: record?.code ?? record?.status })
      // Every refusal is said out loud: permission, a cancelled take, a `status: ok` with no
      // path, a rejected call — a press that ends in silence is indistinguishable from a button
      // that does not work.
      await say(nodeName, refusalText(record))
      trace.done('no-recording', { code: record?.code ?? record?.status ?? null, language })
      return { status: 'no-recording', code: record?.code ?? null }
    }
    const devicePath = record.payload.path
    // The device copies the take straight into our own directory, so the file is ours from the
    // first byte and there is no second copy of somebody else's file to give up.
    const localPath = join(workDir(cacheDir, run), `take-${Date.now()}-${basename(devicePath)}`)
    mkdirSync(dirname(localPath), { recursive: true })
    const copy = await callNode(nodeName, 'files', 'copyFromDevice', { path: devicePath, hostPath: localPath })
    // The take belongs to the person's words: once it is here, the device copy is litter.
    await callNode(nodeName, 'shell', 'exec', { command: `rm -f -- ${shellQuote(devicePath)}` })
    if (copy?.status !== 'ok') {
      releaseNode(nodeName)
      cleanup([localPath])
      log.warn?.('[dsh-voice] the recording did not arrive', { node: nodeName, message: copy?.message })
      await say(nodeName, 'Не смог забрать запись.')
      trace.done('no-copy', { language })
      return { status: 'no-copy' }
    }
    const recordedSeconds = Number(record.payload.seconds)
    if (Number.isFinite(recordedSeconds) && recordedSeconds > 0 && recordedSeconds < minSeconds) {
      releaseNode(nodeName)
      cleanup([localPath])
      trace.done('too-short', { language, seconds: recordedSeconds })
      return { status: 'too-short', code: 'too-short' }
    }
    let text = ''
    let failure = null
    try {
      const transcript = await transcribe(localPath, trace)
      text = String(typeof transcript === 'string' ? transcript : transcript?.text ?? '').trim()
    } catch (error) {
      failure = error
      log.warn?.('[dsh-voice] transcription failed:', error?.message ?? error)
    } finally {
      // The copy exists for the recognition and nothing else: once it has been read it goes, even
      // when the recognizer failed. A file that outlives that is the leftover of a crash.
      cleanup([localPath])
    }
    trace.mark('transcribed')
    // The screen shows what the person said before the model sees it: a long silence is
    // otherwise indistinguishable from a lost recording.
    if (text) pushChat({ node: nodeName, role: 'user', text, trace })
    if (!text) {
      releaseNode(nodeName)
      // "I did not hear you" is a lie when there is no recognizer at all: the reason is named.
      const noRecognizer = failure?.code === 'no_speech'
      await say(nodeName, noRecognizer ? NO_TRANSCRIBER : NOT_HEARD)
      trace.done(noRecognizer ? 'no-stt' : 'empty', { language })
      return { status: noRecognizer ? 'no-stt' : 'empty' }
    }
    let sessionId
    try {
      sessionId = await sessionFor(nodeName, want?.sessionId ?? null, want?.node ?? null)
    } catch (error) {
      // This used to disappear into the outer catch: the words were never delivered, nothing was
      // said, and no closing line was written.
      releaseNode(nodeName)
      log.warn?.('[dsh-voice] could not get a session:', error?.message ?? error)
      await say(nodeName, 'Не смог начать новую сессию.')
      trace.done('no-session', { language })
      return { status: 'no-session' }
    }
    active.set(nodeName, { sessionId })
    // The wait is registered before the message is delivered: a turn that starts
    // and ends quickly otherwise finishes before anyone is awaiting it, and the
    // answer to the *previous* question is what gets spoken.
    awaiting.set(sessionId, watchForAnswer({
      sessionId, node: nodeName, mode: want?.mode ?? 'ptt', trace, synth: 'device',
      who: whoFor(sessionId),
    }))
    try {
      await deliver({ sessionId, text, node: nodeName, mode: want?.mode ?? 'ptt' })
      trace.mark('delivered')
    } catch (error) {
      releaseNode(nodeName)
      awaiting.delete(sessionId)
      log.warn?.('[dsh-voice] delivery failed:', error?.message ?? error)
      await say(nodeName, 'Не смог передать запрос.')
      trace.done('no-session', { language })
      return { status: 'no-session' }
    }
    return { status: 'delivered', session: sessionId, text }
  }

  /**
   * Handle a recording the device pushed itself: no command, the file is already here.
   *
   * The file at `event.path` belongs to `dsh-nodes`. It is read exactly once — copied into our own
   * `work/<run>/<id>.wav` — and removed the moment the copy exists. Everything after that works on
   * the copy alone, which is ours: no path checks, no retention, removed as soon as it is read.
   *
   * Nothing is deduplicated. A repeat of one id is a second exchange, on purpose: when the link is
   * flaky the model answers twice or does not answer at all, and both are accepted. A retry
   * swallowed as "already answered" loses the person's words, which is the worse failure.
   *
   * @param event - `{node, nodeName, id, path, bytes, seconds}` from `dsh-nodes/voice`.
   * @returns a short outcome: `delivered`, `empty`, `no-file`, `no-copy`, `refused-path`.
   */
  async function handleUpload (event) {
    const id = String(event?.id ?? '')
    const path = typeof event?.path === 'string' ? event.path : ''
    if (!path) return { status: 'no-file' }
    const nodeName = event?.nodeName ?? String(event?.node ?? '')
    // The original is removed once it has been copied, so it has to be `dsh-nodes`' file and
    // nothing else: the cache root holds `sessions.json`, `out/` holds the answers waiting for the
    // device, and a symlink is a string that looks local while pointing anywhere. The layout
    // inside `incoming/` is that plugin's business — `<node>/<id>` and `<run>/<node>/<id>` are
    // both real, and neither is ours to judge.
    if (!insideIncoming(path, cacheDir)) {
      log.warn?.('[dsh-voice] refusing a recording outside the incoming directory', {
        path,
        node: nodeName,
        id: id || null,
        stack: new Error('a recording path outside the incoming directory').stack,
      })
      const refused = createTrace({ id: event?.id ?? null, node: nodeName, at: event?.at ?? null, log })
      refused.mark('received')
      refused.done('refused-path', { language })
      return { status: 'refused-path', id: event?.id ?? null }
    }
    const copy = takeCopy(path, id || `take-${Date.now()}`)
    if (!copy) {
      const failed = createTrace({ id: event?.id ?? null, node: nodeName, at: event?.at ?? null, log })
      failed.mark('received')
      failed.done('no-copy', { language })
      return { status: 'no-copy', id: event?.id ?? null }
    }
    try {
      return await exchangeFromFile(event, nodeName, copy)
    } catch (error) {
      // Rethrowing would only reach the Host's event listener: one line here says which exchange
      // broke, and the person is told what happened by the exchange itself.
      log.warn?.('[dsh-voice] uploaded exchange failed:', error?.message ?? error)
      return { status: 'failed', id: event?.id ?? null }
    } finally {
      // The copy is normally gone after the recognition; this is the belt for the braces, so a
      // failure cannot leave a file that only the hourly sweep would find.
      cleanup([copy])
    }
  }

  /**
   * Transcribe our copy of a recording and answer it.
   *
   * @param event - the upload event, for the id and the client's timings.
   * @param nodeName - the node to speak to.
   * @param copyPath - the copy in `work/<run>/`, ours to read and to remove.
   * @returns a short outcome for the log.
   */
  async function exchangeFromFile (event, nodeName, copyPath) {
    const trace = createTrace({ id: event?.id ?? null, node: nodeName, at: event?.at ?? null, log })
    trace.mark('received')
    const seconds = Number(event?.seconds)
    if (Number.isFinite(seconds) && seconds > 0 && seconds < minSeconds) {
      // Nothing worth recognizing: the session stays untouched and the device is told nothing —
      // the person knows they only brushed the button.
      trace.done('too-short', { language, seconds })
      return { status: 'too-short', id: event?.id ?? null, seconds }
    }
    let text = ''
    let failure = null
    try {
      const transcript = await transcribe(copyPath, trace)
      text = String(typeof transcript === 'string' ? transcript : transcript?.text ?? '').trim()
    } catch (error) {
      failure = error
      log.warn?.('[dsh-voice] transcription failed:', error?.message ?? error)
    } finally {
      // The copy existed for the recognition: once it has been read it goes, even when the
      // recognizer failed. A file outliving that is the leftover of a crash, not a recording.
      cleanup([copyPath])
    }
    trace.mark('transcribed')
    if (text) pushChat({ node: nodeName, role: 'user', text, id: event?.id ?? null, trace })
    if (!text) {
      const noRecognizer = failure?.code === 'no_speech'
      await say(nodeName, noRecognizer ? NO_TRANSCRIBER : NOT_HEARD)
      trace.done(noRecognizer ? 'no-stt' : 'empty', { language })
      return { status: noRecognizer ? 'no-stt' : 'empty', id: event?.id ?? null }
    }
    let sessionId
    try {
      sessionId = await sessionFor(nodeName, event?.sessionId ?? null, event?.node ?? null)
    } catch (error) {
      // The exception used to reach the outer catch: no answer, no words, and no closing line.
      log.warn?.('[dsh-voice] could not get a session:', error?.message ?? error)
      await say(nodeName, 'Не смог начать новую сессию.')
      trace.done('no-session', { language })
      return { status: 'no-session', id: event?.id ?? null }
    }
    active.set(nodeName, { sessionId })
    // The wait is registered before the message is delivered: a turn that starts and ends
    // quickly would otherwise finish before anyone awaits it.
    awaiting.set(sessionId, watchForAnswer({
      sessionId, node: nodeName, mode: event?.mode ?? 'upload', trace, synth: event?.synth ?? 'device',
      who: whoFor(sessionId),
    }))
    try {
      await deliver({ sessionId, text, node: nodeName, mode: 'upload' })
      trace.mark('delivered')
    } catch (error) {
      awaiting.delete(sessionId)
      releaseNode(nodeName)
      log.warn?.('[dsh-voice] delivery failed:', error?.message ?? error)
      await say(nodeName, 'Не смог передать запрос.')
      trace.done('no-session', { language })
      return { status: 'no-session' }
    }
    return { status: 'delivered', session: sessionId, text, id: event?.id ?? null }
  }

  /**
   * Warm the synthesizer up when the person opens the voice screen.
   *
   * The model sleeps after ten idle minutes, and the first answer after that pays for the wake-up.
   * Opening the screen is the earliest honest signal that words are coming.
   *
   * Nothing is created here: no session, no exchange, no line on the screen. A node without a
   * `voice` API is not a partner in this at all, and a press that follows within a minute finds the
   * work already done.
   *
   * @param event - `{node, nodeName}` from `dsh-nodes/voice-warmup`.
   * @returns `{status}`: `ready`, `skipped`, `failed` or `not-voice`.
   */
  async function handleWarmup (event) {
    const nodeName = event?.nodeName ?? String(event?.node ?? '')
    if (!nodeName) return { status: 'failed' }
    const trace = createTrace({ id: `warmup-${nodeName}`, node: nodeName, log })
    // A device that does not speak is not ours to warm.
    if (typeof nodes.api === 'function' && !nodes.api(nodeName, 'voice')) {
      trace.mark('warmup', { result: 'not-voice' })
      trace.done('not-voice', { language })
      return { status: 'not-voice' }
    }
    const now = Date.now()
    // The map is keyed by a name that comes from an event, and only the names warmed inside the
    // debounce window can change an answer: the rest are dropped instead of being held for the
    // lifetime of the host.
    for (const [name, at] of warmups) if (now - at >= warmupDebounceMs) warmups.delete(name)
    const last = warmups.get(nodeName) ?? 0
    if (now - last < warmupDebounceMs) {
      // Entering, leaving and entering again within a minute must not wake the model twice.
      trace.mark('warmup', { result: 'skipped' })
      trace.done('skipped', { language })
      return { status: 'skipped' }
    }
    warmups.set(nodeName, now)
    trace.mark('warmup', { result: 'ready' })
    const speech = tts()
    if (typeof speech?.warmup !== 'function') {
      trace.done('ready', { language, warmup: 'no-service' })
      return { status: 'ready' }
    }
    try {
      await speech.warmup()
      trace.done('ready', { language })
      return { status: 'ready' }
    } catch (error) {
      // A cold model costs a slow first answer; a broken warmup must cost nothing at all.
      log.warn?.('[dsh-voice] the warmup failed:', error?.message ?? error)
      trace.done('failed', { language, error: String(error?.message ?? error).slice(0, 80) })
      return { status: 'failed' }
    }
  }

  /**
   * A report about a broken thing on the device, delivered as a fact for the host.
   *
   * It is not a person speaking and not an answer to anything: the message is injected without
   * waking an idle session (when the runner allows it) and marked with `source.bugReport`, so both
   * the model and a later reader can tell it from a human turn. Nothing is spoken.
   *
   * @param report - `{node, nodeName, id, kind, text, app}` from `dsh-nodes/bug-report`.
   * @returns `{status}` for the log.
   */
  async function handleBugReport (report) {
    const nodeName = report?.nodeName ?? String(report?.node ?? '')
    const sessionId = bindings.get(nodeName) ?? null
    if (!sessionId) {
      log.info?.('[dsh-voice] a bug report arrived for a node with no session', { node: nodeName, kind: report?.kind ?? null })
      return { status: 'no-session' }
    }
    const lines = [
      'отчёт с устройства: ' + (report?.kind === 'tts-failed' ? 'синтез речи не удался' : (report?.kind || 'неизвестная деградация')),
      report?.id ? `обмен: ${report.id}` : null,
      report?.app ? `приложение: ${report.app}` : null,
      report?.text ? `ошибка: ${report.text}` : null,
    ].filter(Boolean)
    try {
      const resolved = await sessionController.resolveAgent(sessionId)
      if (!resolved || resolved.error || !resolved.agent) throw new Error(`сессия ${sessionId} недоступна`)
      const built = typeof createUserMessage === 'function'
        ? createUserMessage({
          content: [{ type: 'text', text: lines.join('\n') }],
          source: { kind: 'dsh-nodes', bugReport: true, device: nodeName, exchange: report?.id ?? null },
        })
        : null
      const message = built ?? {
        id: `bug-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text: lines.join('\n') }],
        source: { kind: 'dsh-nodes', bugReport: true, device: nodeName, exchange: report?.id ?? null },
      }
      // `inject` never wakes an idle driver, which is exactly what a fact needs; a runner without
      // it still records the message through the ordinary path.
      if (typeof resolved.agent.inject === 'function') resolved.agent.inject(message)
      else resolved.agent.followup(message)
      Promise.resolve(sessions?.flush?.(resolved.agent.session)).catch(() => {})
      log.info?.('[dsh-voice] bug report delivered', { session: sessionId, kind: report?.kind ?? null })
      return { status: 'delivered' }
    } catch (error) {
      log.warn?.('[dsh-voice] could not deliver the bug report:', error?.message ?? error)
      return { status: 'failed' }
    }
  }

  /**
   * Feed every session event here; the answer is spoken when its turn completes.
   *
   * @param session - the session the event belongs to (`session.id`).
   * @param event - one committed session event.
   */
  async function observeSessionEvent (session, event) {
    const sessionId = session?.id ?? session?.sessionId ?? null
    if (!sessionId || !awaiting.has(sessionId)) return
    if (event?.type === 'turn/start') {
      drafts.delete(sessionId)
      const waiting = awaiting.get(sessionId)
      // The first turn that opens after the delivery is the one to answer; a
      // later turn belongs to whoever writes into the session next.
      if (waiting && waiting.turn === null) {
        waiting.turn = event.data?.turn ?? null
        waiting.trace?.mark('turn-start', { turn: waiting.turn })
      }
      return
    }
    if (event?.type === 'assistant/message') {
      const assistant = assistantTextOf(event)
      if (assistant) drafts.set(sessionId, assistant.text)
      // One `activity` per tool call, in order: the flag on the screen must move while the
      // answer is being built, and each step names the tool that is running.
      const waiting = awaiting.get(sessionId)
      if (waiting) {
        for (const name of toolCallNamesOf(event)) {
          waiting.activity = (waiting.activity ?? 0) + 1
          pushActivity({ node: waiting.node, n: waiting.activity, name, id: waiting.trace?.id ?? null, trace: waiting.trace })
        }
      }
      return
    }
    if (event?.type !== 'turn/end') return
    const reason = rawReasonOf(event)
    const waiting = awaiting.get(sessionId)
    if (!waiting) return
    // Before the awaited turn opens, any end belongs to work that started
    // earlier — the previous question — and must not consume this wait.
    if (waiting.turn === null) return
    if (event.data?.turn !== waiting.turn) return
    const text = drafts.get(sessionId) ?? ''
    const target = finishAwaiting(sessionId)
    if (!target) return
    target.trace?.mark('turn-end', { reason })
    if (reason !== 'completed') {
      // A cancelled or failed turn is closed, not spoken: there is no answer to read, and a
      // stale wait would hold the device until the next press.
      target.trace?.done(reason, { synth: target.synth ?? 'device', language })
      return
    }
    const { speak, screen } = splitReply(text)
    const spoken = speak.trim()
    // What to show and what to say are two different things: the screen gets the part after the
    // second rule, while the voice must say exactly what the model wrote under the mark. Handing
    // the screen text to a speech engine was how a command dump got read aloud instead of the
    // answer.
    const forScreen = screen?.trim() ? screen : spoken
    target.trace?.mark('split', { speakChars: spoken.length, textChars: forScreen.length })
    if (!spoken && !forScreen) {
      target.trace?.done('silent', { synth: target.synth ?? 'device', language })
      return
    }
    // The answer travels as one chat message that carries the speech: the device queues it
    // itself, so nothing here waits for a voice to finish.
    await answerWith({
      sessionId,
      text: forScreen,
      speak: spoken,
      node: target.node,
      trace: target.trace,
      synth: target.synth,
      who: target.who ?? null,
      id: target.trace?.id ?? null,
    })
  }

  /**
   * The configured playback tempo, applied to host audio only.
   *
   * The tempo belongs to the engine that speaks, and the service names it through
   * `preferredSpeed()`. It used to be read from `snapshot().selection.speed`, a field the
   * service no longer returns — every voice answer was played at 1.0 whatever the settings
   * said, and the settings card looked broken because it was.
   */
  function tempo () {
    const configured = Number(tts()?.preferredSpeed?.() ?? 1)
    return Number.isFinite(configured) && configured > 0 ? configured : 1
  }

  /**
   * Ask the service for audio; a missing service is a failure, not a silence.
   *
   * `synth=host` on a host without a synthesizer lands here: the answer takes the same degraded
   * path as a broken provider — the device engine reads it and the screen says why.
   */
  async function synthesize (text) {
    const speech = tts()
    if (!speech?.resolve || !speech?.synthesize) throw new Error('синтез речи на хосте не установлен')
    // The provider speaks at its own rate: a tempo belongs to playback, not to synthesis.
    const spec = speech.resolve({ text, speed: 1, format: 'wav' })
    return await speech.synthesize(spec, new AbortController().signal)
  }

  /**
   * Register the expectation of an answer, with a deadline.
   *
   * @param entry - what the exchange knows: the session, the node, the trace and the synth mode.
   * @returns the entry, with its activity counter at zero and a timer armed.
   */
  function watchForAnswer (entry) {
    const record = { ...entry, turn: null, activity: 0 }
    record.timer = setTimeout(() => {
      // The turn never came back. Say so, free the node, and let the next press through.
      const stuck = finishAwaiting(entry.sessionId)
      if (!stuck) return
      stuck.trace?.mark('turn-end', { reason: 'timeout' })
      // Three minutes of silence are indistinguishable from a dead button, and the person is
      // holding the phone: the device says the one thing worth saying, in its own voice. It is a
      // report, not an answer — a device that cannot be reached must not swallow it.
      Promise.resolve(say(stuck.node, EXCHANGE_TIMEOUT_TEXT)).catch(() => {})
      stuck.trace?.done('timeout', { synth: stuck.synth ?? 'device', language, said: 'timeout' })
      log.warn?.('[dsh-voice] the answer never came, releasing the exchange', { session: entry.sessionId })
    }, exchangeTimeoutMs)
    record.timer.unref?.()
    return record
  }

  /**
   * Take the waiting entry off the books, together with its timer and its node slot.
   *
   * @param sessionId - the session whose answer is no longer expected.
   * @returns the entry that was waiting, or null.
   */
  function finishAwaiting (sessionId) {
    const entry = awaiting.get(sessionId)
    if (!entry) return null
    awaiting.delete(sessionId)
    drafts.delete(sessionId)
    if (entry.timer) clearTimeout(entry.timer)
    if (entry.node) releaseNode(entry.node)
    return entry
  }

  /**
   * The node has nothing in flight any more.
   *
   * Nothing is applied here: the loop keeps state, not an order of operations. A command that
   * arrives while an exchange runs acts at once and the exchange is dropped (see
   * `abandonExchange`), so there is never a request waiting for this moment.
   *
   * @param nodeName - the node that is no longer busy.
   */
  function releaseNode (nodeName) {
    active.delete(nodeName)
  }

  /**
   * Drop whatever is still in flight for a node.
   *
   * The person asked for a new conversation: the exchange they interrupted is no longer
   * interesting. Its answer will still arrive from the harness — a turn in flight cannot be
   * un-run — and `finishAwaiting` returns null for a session it no longer knows, which is the
   * whole of "an old answer is dropped".
   *
   * @param nodeName - the node whose work is abandoned.
   * @returns how many exchanges were abandoned.
   */
  function abandonExchange (nodeName) {
    let abandoned = 0
    for (const [sessionId, entry] of [...awaiting.entries()]) {
      if (entry.node !== nodeName) continue
      clearTimeout(entry.timer)
      awaiting.delete(sessionId)
      drafts.delete(sessionId)
      abandoned += 1
    }
    active.delete(nodeName)
    return abandoned
  }

  /** Drop the node → session binding so the next input starts a new conversation. */
  function forgetBinding (nodeName) {
    if (!bindings.has(nodeName)) return false
    bindings.delete(nodeName)
    saving = saving.then(() => saveBindings(cacheDir, bindings, log)).catch(() => {})
    return true
  }

  /**
   * "New session" from the device.
   *
   * A reset never interrupts a running exchange: the binding is dropped right away when the node is
   * idle, and deferred to its end when it is not.
   *
   * @param event - `{node, nodeName}` from `dsh-nodes/voice-new-session`.
   * @returns `{status}` for the log.
   */
  function handleNewSession (event) {
    const nodeName = event?.nodeName ?? String(event?.node ?? '')
    if (!nodeName) return { status: 'no-node' }
    const trace = createTrace({ id: `new-session-${nodeName}`, node: nodeName, log })
    trace.mark('new-session')
    // No waiting for the node to go idle: a command is an order, not a wish. Whatever is in
    // flight is dropped — the person asked for a new conversation, and an answer to the old one
    // is worth less than a button that works when it is pressed.
    const abandoned = abandonExchange(nodeName)
    forgetBinding(nodeName)
    trace.done('ok', { abandoned, language })
    log.info?.('[dsh-voice] the binding is dropped on request', { node: nodeName, abandoned })
    return { status: 'ok', abandoned }
  }

  /**
   * The reason of a turn end in either shape DSH may hand it over: a plain string or an object
   * with a `kind`. A completed turn is the only one that speaks.
   *
   * @param event - the `turn/end` event.
   * @returns a reason string, `unknown` when it carries none.
   */
  function rawReasonOf (event) {
    const reason = event?.data?.reason
    const value = typeof reason === 'string' ? reason : reason?.kind
    return typeof value === 'string' && value ? value : 'unknown'
  }

  /**
   * Show the progress of one tool call.
   *
   * @param args - node, the counter inside the exchange, the tool name, the exchange id, trace.
   */
  function pushActivity ({ node, n, name, id = null, trace = null }) {
    try {
      const pending = nodes.call(node, 'voice', 'activity', { n, name, ...id ? { id } : {} })
      if (pending && typeof pending.catch === 'function') {
        pending.catch((error) => log.warn?.('[dsh-voice] the screen did not take the activity:', error?.message ?? error))
      }
    } catch (error) {
      log.warn?.('[dsh-voice] the screen did not take the activity:', error?.message ?? error)
    }
    trace?.mark('activity', { n, name })
  }

  /**
   * Send the answer as one chat message, with the audio when the host is the one speaking.
   *
   * @param args - session, the text to show, the node, the trace, the synth mode and the id.
   */
  async function answerWith ({ sessionId, text, speak = '', node, trace = null, synth = 'device', who = null, id = null }) {
    const spoken = String(speak ?? '').trim()
    const hostAudio = synth === 'host' && Boolean(spoken)
    let audioPath = null
    let audioSeconds = null
    // The device shows the degradation to the person: a silent fallback that looks like success is
    // worse than a slightly ugly line.
    let degraded = null
    // Audio is rendered from what must be heard, never from what must be read.
    if (hostAudio) {
      try {
        const speech = await synthesize(spoken)
        audioSeconds = Number(speech.seconds?.toFixed?.(2) ?? speech.seconds)
        // Both files live under this run's `out/`: the wav is temporary, the answer waits there
        // for the device to fetch it, and neither can be confused with another run's answer.
        mkdirSync(answersDir, { recursive: true })
        const wavPath = join(answersDir, `say-${Date.now()}.wav`)
        writeFileSync(wavPath, speech.audio)
        // The tempo applied to the file and the length it actually has: a settings card that
        // says 1.45 and a file that plays at 1.0 is invisible without these two numbers.
        // The tempo applied and the length the provider reported. The length of the file
        // itself is measured after the conversion — see `encoded` — because at this point the
        // file does not exist yet.
        trace?.mark('synthesized', { seconds: audioSeconds, tempo: tempo() })
        audioPath = join(answersDir, `${id ?? Date.now()}.ogg`)
        try {
          await toVoiceNote(wavPath, audioPath, tempo(), { signal: new AbortController().signal })
        } finally {
          cleanup([wavPath])
        }
        // What the listener will actually get: the length on disk next to the provider's claim.
        // Two numbers that differ tell a tempo problem from a wrong estimate.
        trace?.mark('encoded', { fileSeconds: await durationOf(audioPath) })
      } catch (error) {
        // The device engine is always there; a broken synthesizer costs the voice, not the answer.
        log.warn?.('[dsh-voice] synthesis failed, the device will speak:', error?.message ?? error)
        trace?.mark('tts-failed', { error: error?.message?.slice(0, 80) ?? String(error) })
        degraded = { kind: 'tts-failed', message: String(error?.message ?? error).slice(0, 200) }
        audioPath = null
      }
    }
    if (audioPath) {
      // One command carries both halves: the line to show and the file to play. The device
      // downloads it by this command's `seq` — the only live ticket there is — and answers at once.
      await answerCommand({ node, id, text, speak: spoken, who, audioPath, seconds: audioSeconds, trace })
    } else {
      // No audio: the line goes to the screen and the device engine reads it, if there is anything
      // to read at all.
      pushChat({ node, role: 'assistant', text, speak: spoken, id, say: Boolean(spoken), who, degraded, trace })
    }
    trace?.done(hostAudio && !audioPath ? 'tts-failed' : 'ok',
      { synth: audioPath ? 'host' : 'device', language })
    log.info?.('[dsh-voice] answered', { session: sessionId, synth: audioPath ? 'host' : 'device', speakChars: spoken.length })
    return { answered: true }
  }

  /**
   * Hand the answer to the device as one command that carries the line and the audio.
   *
   * `voice.answer` stays open while the device downloads the file by its `seq` and then answers
   * `{"status":"ok","payload":{"queued":true}}`; the file is removed once that answer arrives, with
   * a timer as the guard against a device that never replies.
   *
   * @param args - node, exchange id, what to show, what to say, the persona, the file and its length.
   */
  async function answerCommand ({ node, id, text, speak, who, audioPath, seconds, trace = null }) {
    const pending = nodes.call(node, 'voice', 'answer', {
      ...id ? { id } : {},
      text,
      ...speak ? { speak } : {},
      ...who?.name ? { who } : {},
      ...Number.isFinite(Number(seconds)) ? { seconds: Number(seconds) } : {},
      // The path travels even though the device does not read it: the download route resolves the
      // file from `command.args.path`, and the command is the ticket.
      path: audioPath,
    })
    const guard = setTimeout(() => cleanup([audioPath]), AUDIO_TTL_MS)
    guard.unref?.()
    try {
      // A device that is not on its socket cannot answer, and `nodes.call` has no deadline of
      // its own when the node has no `default_timeout`. Without this the exchange never closes:
      // the node stays "awaiting", `new-session` is deferred forever, and the screen sits on
      // "принято хостом" with no answer. A deadline turns that into a stated failure.
      const outcome = await withDeadline(pending, ANSWER_DEADLINE_MS)
      if (outcome === DEADLINE) {
        log.warn?.('[dsh-voice] устройство не подтвердило ответ за отведённое время', {
          node, id, deadlineMs: ANSWER_DEADLINE_MS,
        })
        trace?.mark('answered', { via: 'timeout' })
        return null
      }
      if (outcome?.status !== 'ok') {
        log.warn?.('[dsh-voice] the device did not take the answer:', outcome?.message ?? outcome?.code)
      }
      trace?.mark('answered', { via: 'voice.answer' })
      return outcome
    } catch (error) {
      log.warn?.('[dsh-voice] the answer command failed:', error?.message ?? error)
      return null
    } finally {
      clearTimeout(guard)
      cleanup([audioPath])
    }
  }

  if (typeof on === 'function') {
    const dispose = on('session/event', (session, event) => {
      void observeSessionEvent(session, event)
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    // A session can be closed while an answer is still expected: nothing will arrive then, and
    // the device must not stay booked.
    const disposeDisposed = on('session/disposed', (session) => {
      const sessionId = session?.id ?? session?.sessionId ?? null
      if (!sessionId) return
      const gone = finishAwaiting(sessionId)
      gone?.trace?.done('disposed', { synth: gone.synth ?? 'device', language })
    })
    if (typeof disposeDisposed === 'function') disposers.push(disposeDisposed)
  }

  return {
    handle,
    handleUpload,
    handleNewSession,
    handleBugReport,
    handleWarmup,
    observeSessionEvent,
    /** The directory name this run owns inside the cache. */
    runId: run,
    awaiting,
    /** The directory this run owns for its copies: exposed so a test can look inside. */
    work: workDir(cacheDir, run),
    /** When each node last warmed the synthesizer up: the same, for the debounce map. */
    warmups,
    dispose () {
      clearInterval(sweepTimer)
      stopWatching()
      awaiting.clear()
      drafts.clear()
      active.clear()
      warmups.clear()
    },
  }
}
