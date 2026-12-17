'use strict'

/**
 * Speech-to-text for voice notes.
 *
 * WhatsApp voice notes arrive as `audioMessage` (usually Ogg/Opus, ptt).
 * The note is downloaded and sent to an OpenAI-compatible
 * /audio/transcriptions endpoint. Groq's Whisper is a good default and can
 * reuse the main AI provider credentials.
 *
 *   AI_VOICE=on|off                 default on
 *   AI_VOICE_BASE_URL               default AI_BASE_URL
 *   AI_VOICE_API_KEY                default AI_API_KEY
 *   AI_VOICE_MODEL                  default whisper-large-v3-turbo
 *   AI_VOICE_FALLBACK_MODEL         default whisper-large-v3
 *   AI_VOICE_TIMEOUT_MS             default 60000
 *
 * This only turns speech into text. The agent never sends voice replies.
 */

const { downloadContentFromMessage } = require('@whiskeysockets/baileys')

const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const MAX_TRANSCRIPT_CHARS = 4000
const CACHE_LIMIT = 300
const MEDIA_CACHE_LIMIT = 300
const CACHE_TTL_MS = 6 * 60 * 60 * 1000

const cache = new Map() // message id -> { text, at }
const mediaCache = new Map() // message id -> { content, at }, for quoted notes
const inflight = new Map() // message id -> promise
const cooldowns = new Map() // model -> until

const log = (...args) => console.log('[voice]', ...args)

let downloader = downloadContentFromMessage

function envValue(name) {
  return String(process.env[name] || '').trim()
}

function voiceConfig() {
  const baseUrl = (envValue('AI_VOICE_BASE_URL') || envValue('AI_BASE_URL') || 'https://api.openai.com/v1')
    .replace(/\/+$/, '')
  const apiKey = envValue('AI_VOICE_API_KEY') || envValue('AI_API_KEY')
  const primary = envValue('AI_VOICE_MODEL') || 'whisper-large-v3-turbo'
  const fallback = envValue('AI_VOICE_FALLBACK_MODEL') || 'whisper-large-v3'
  const models = [...new Set([primary, fallback].filter(Boolean))]
  const timeout = Number(envValue('AI_VOICE_TIMEOUT_MS') || 60_000)
  return {
    baseUrl,
    apiKey,
    models,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 60_000,
  }
}

function enabled() {
  const flag = String(process.env.AI_VOICE || 'on').toLowerCase()
  if (flag === 'off' || flag === '0' || flag === 'false' || flag === 'no') return false
  const config = voiceConfig()
  return Boolean(config.baseUrl && config.apiKey && config.models.length)
}

function idOf(msg) {
  return String(
    (msg && msg.id)
    || (msg && msg.key && msg.key.id)
    || (msg && msg.fakeObj && msg.fakeObj.key && msg.fakeObj.key.id)
    || '',
  )
}

function unwrapContainer(node) {
  let current = node
  for (let i = 0; i < 4 && current && typeof current === 'object'; i++) {
    const inner = (current.ephemeralMessage && current.ephemeralMessage.message)
      || (current.viewOnceMessage && current.viewOnceMessage.message)
      || (current.viewOnceMessageV2 && current.viewOnceMessageV2.message)
      || (current.viewOnceMessageV2Extension && current.viewOnceMessageV2Extension.message)
      || (current.documentWithCaptionMessage && current.documentWithCaptionMessage.message)
    if (!inner || inner === current) break
    current = inner
  }
  return current
}

/** True for a sound sticker, which is not an ordinary voice note. */
function isSoundSticker(node) {
  if (!node) return false
  if (node.audioStickerMessage) return true
  if (node.stickerMessage && node.stickerMessage.audioMessage) return true
  if (node.audioMessage && (
    node.isAnimated !== undefined
    || node.isAvatar !== undefined
    || node.stickerSentTs !== undefined
  )) return true
  return false
}

function downloadable(content) {
  return Boolean(content && content.mediaKey && (content.url || content.directPath))
}

function cachedContent(id) {
  if (!id) return null
  const entry = mediaCache.get(String(id))
  if (!entry) return null
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    mediaCache.delete(String(id))
    return null
  }
  return entry.content
}

function numberValue(value) {
  if (typeof value === 'number') return value
  if (value && typeof value.toNumber === 'function') {
    try { return value.toNumber() } catch (_) {}
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function makeInfo(content, id) {
  if (!content || typeof content !== 'object') return null
  // Quoted audio sometimes carries only metadata, not the download keys.
  // Fall back to the copy remembered when the note first arrived.
  const media = downloadable(content) ? content : (cachedContent(id) || content)
  return {
    kind: media.ptt === false ? 'audio' : 'voice',
    content: media,
    id: id ? String(id) : '',
    seconds: numberValue(media.seconds),
  }
}

/** Find a voice note / audio message on a message (also works on msg.quoted). */
function audioInfo(msg) {
  if (!msg || typeof msg !== 'object') return null
  const type = String(msg.type || '')
  const content = msg.msg || null
  const id = idOf(msg)

  if (content) {
    if (type === 'audioMessage' && !isSoundSticker(content)) {
      return makeInfo(content, id)
    }
    if (type === 'viewOnceMessage' || type === 'viewOnceMessageV2' || type === 'viewOnceMessageV2Extension') {
      const innerType = String(content.type || '')
      if (innerType === 'audioMessage' && !isSoundSticker(content)) return makeInfo(content, id)
    }
    if (
      content.audioMessage
      && type !== 'stickerMessage'
      && type !== 'audioStickerMessage'
      && !content.stickerMessage
      && !content.audioStickerMessage
    ) {
      return makeInfo(content.audioMessage, id)
    }
    if (
      content.message
      && type !== 'stickerMessage'
      && type !== 'audioStickerMessage'
    ) {
      const innerContent = unwrapContainer(content)
      if (innerContent && innerContent.audioMessage && !isSoundSticker(innerContent)) {
        return makeInfo(innerContent.audioMessage, id)
      }
    }
  }

  // Raw Baileys message shapes, used by tests and the upsert cache.
  const message = msg.message ? unwrapContainer(msg.message) : null
  if (message && message.audioMessage && !isSoundSticker(message)) {
    return makeInfo(message.audioMessage, id)
  }
  return null
}

function hasAudio(msg) {
  return Boolean(audioInfo(msg))
}

/** True when the message itself or the message it replies to is audio. */
function hasAnyAudio(msg) {
  return Boolean(audioInfo(msg) || (msg && msg.quoted && audioInfo(msg.quoted)))
}

function cacheGet(id) {
  if (!id) return ''
  const entry = cache.get(String(id))
  if (!entry) return ''
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(String(id))
    return ''
  }
  return entry.text
}

function cacheSet(id, text) {
  if (!id) return
  cache.set(String(id), { text, at: Date.now() })
  while (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
}

function cooling(model) {
  const until = cooldowns.get(model) || 0
  if (until <= Date.now()) {
    if (until) cooldowns.delete(model)
    return 0
  }
  return until - Date.now()
}

function setCooldown(model, ms) {
  cooldowns.set(model, Date.now() + ms)
}

function baseMime(mimetype) {
  return String(mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg'
}

function extensionFor(mimetype) {
  const mime = baseMime(mimetype).toLowerCase()
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3'
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a'
  if (mime.includes('wav')) return 'wav'
  if (mime.includes('webm')) return 'webm'
  if (mime.includes('flac')) return 'flac'
  return 'ogg'
}

async function callTranscription(model, buffer, mimetype, filename, config) {
  const form = new FormData()
  form.append('model', model)
  form.append('response_format', 'json')
  form.append('file', new Blob([buffer], { type: mimetype }), filename)

  const res = await fetch(`${config.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.apiKey}` },
    body: form,
    signal: AbortSignal.timeout(config.timeoutMs),
  })
  const raw = await res.text()
  let data = null
  try { data = JSON.parse(raw) } catch (_) {}

  if (!res.ok) {
    const detail = (data && data.error && (data.error.message || data.error)) || raw || res.statusText
    const err = new Error(`Transcription API ${res.status}: ${String(detail).slice(0, 240)}`)
    err.status = res.status
    throw err
  }

  const text = String((data && data.text) || '').replace(/\s+/g, ' ').trim()
  if (!text) {
    const err = new Error('The transcription was empty.')
    err.empty = true
    throw err
  }
  return text.slice(0, MAX_TRANSCRIPT_CHARS)
}

/** Send a raw audio buffer to the transcription API. '' when it fails. */
async function transcribeBuffer(buffer, { mimetype = 'audio/ogg', filename = '' } = {}) {
  if (!buffer || !buffer.length) return ''
  const config = voiceConfig()
  if (!config.apiKey || !config.models.length) return ''

  const mime = baseMime(mimetype)
  const name = filename || `voice.${extensionFor(mime)}`
  let lastError = null

  for (const model of config.models) {
    if (cooling(model)) {
      log(`${model} is cooling down; skipping`)
      continue
    }
    try {
      const text = await callTranscription(model, buffer, mime, name, config)
      cooldowns.delete(model)
      return text
    } catch (err) {
      lastError = err
      const status = err && err.status
      const transient = !status || status === 429 || (status >= 500 && status <= 599)
      if (!err.empty && (transient || status === 401 || status === 403 || status === 404)) {
        const wait = status === 401 || status === 403 || status === 404 ? 30 * 60_000 : 5 * 60_000
        setCooldown(model, wait)
      }
      log(`${model} failed (${status || err.message}); trying next`)
    }
  }

  if (lastError) log('all models failed:', String((lastError && lastError.message) || lastError))
  return ''
}

async function readAudio(info) {
  const content = info && info.content
  if (!content) throw new Error('no audio content')

  const declared = numberValue(content.fileLength)
  if (declared > MAX_AUDIO_BYTES) throw new Error('the voice note is too large')

  const stream = await downloader(content, 'audio')
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_AUDIO_BYTES) throw new Error('the voice note is too large')
    chunks.push(buffer)
  }
  const buffer = Buffer.concat(chunks)
  if (!buffer.length) throw new Error('the downloaded voice note is empty')
  return buffer
}

async function transcribeMedia(info) {
  if (!info || !info.content || !enabled()) return ''
  const key = info.id ? String(info.id) : ''

  if (key) {
    const cached = cacheGet(key)
    if (cached) return cached
    if (inflight.has(key)) return inflight.get(key)
  }

  const task = (async () => {
    const buffer = await readAudio(info)
    const text = await transcribeBuffer(buffer, { mimetype: info.content.mimetype })
    if (text && key) cacheSet(key, text)
    return text
  })()

  if (key) {
    inflight.set(key, task)
    task.finally(() => { inflight.delete(key) }).catch(() => {})
  }
  return task
}

function labelFor(kind, target) {
  if (kind === 'audio') {
    return target === 'quoted' ? 'The user is replying to an audio message' : 'The user sent an audio message'
  }
  return target === 'quoted' ? 'The user is replying to a voice note' : 'The user sent a voice note'
}

function formatNote(kind, target, text) {
  return `[${labelFor(kind, target)}; a speech-to-text model heard: "${text}"]`
}

function failureNote(kind, target) {
  const what = kind === 'audio' ? 'audio message' : 'voice note'
  return `[${labelFor(kind, target)}, but it could not be transcribed right now. Tell them briefly that you could not hear it and ask them to type the message or resend the ${what}.]`
}

/**
 * Transcription block for the chat model: the message's own voice note first,
 * then one being quoted. '' when there is no audio or transcription is off.
 */
async function transcribeFor(msg) {
  if (!enabled()) return ''

  const direct = audioInfo(msg)
  if (direct) {
    let text = ''
    try {
      text = await transcribeMedia(direct)
    } catch (err) {
      log('direct note failed:', String((err && err.message) || err))
    }
    return text ? formatNote(direct.kind, 'sent', text) : failureNote(direct.kind, 'sent')
  }

  const quoted = msg && msg.quoted ? audioInfo(msg.quoted) : null
  if (quoted) {
    let text = ''
    try {
      text = await transcribeMedia(quoted)
    } catch (err) {
      log('quoted note failed:', String((err && err.message) || err))
    }
    return text ? formatNote(quoted.kind, 'quoted', text) : failureNote(quoted.kind, 'quoted')
  }

  return ''
}

/**
 * Remember a voice note's media descriptor by message id. Quoted messages
 * often lose their download keys; this lets the agent still transcribe them.
 * Only metadata is stored, never the audio bytes.
 */
function remember(raw) {
  try {
    if (!raw || !raw.key || !raw.key.id || !raw.message) return null
    const info = audioInfo({ message: raw.message, key: raw.key, id: raw.key.id })
    if (!info || !info.content || !downloadable(info.content)) return null
    const id = String(raw.key.id)
    mediaCache.set(id, { content: info.content, at: Date.now() })
    while (mediaCache.size > MEDIA_CACHE_LIMIT) {
      const oldest = mediaCache.keys().next().value
      mediaCache.delete(oldest)
    }
    return info.content
  } catch (_) {
    return null
  }
}

function setDownloaderForTests(fn) {
  downloader = typeof fn === 'function' ? fn : downloadContentFromMessage
}

function resetForTests() {
  cache.clear()
  mediaCache.clear()
  inflight.clear()
  cooldowns.clear()
  downloader = downloadContentFromMessage
}

module.exports = {
  enabled,
  hasAudio,
  hasAnyAudio,
  audioInfo,
  transcribeBuffer,
  transcribeFor,
  remember,
  _cache: cache,
  _mediaCache: mediaCache,
  _setDownloaderForTests: setDownloaderForTests,
  _resetForTests: resetForTests,
}
