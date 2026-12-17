'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const transcribe = require('../src/transcribe')

const KEYS = [
  'AI_VOICE',
  'AI_BASE_URL',
  'AI_API_KEY',
  'AI_VOICE_BASE_URL',
  'AI_VOICE_API_KEY',
  'AI_VOICE_MODEL',
  'AI_VOICE_FALLBACK_MODEL',
  'AI_VOICE_TIMEOUT_MS',
]

function configure(t, extra = {}) {
  const saved = {}
  for (const key of KEYS) saved[key] = process.env[key]
  for (const key of KEYS) delete process.env[key]
  Object.assign(process.env, {
    AI_VOICE: 'on',
    AI_BASE_URL: 'https://voice.example/v1',
    AI_API_KEY: 'voice-key',
    AI_VOICE_MODEL: 'primary-model',
    AI_VOICE_FALLBACK_MODEL: 'fallback-model',
    ...extra,
  })
  transcribe._resetForTests()
  const originalFetch = global.fetch
  t.after(() => {
    global.fetch = originalFetch
    transcribe._resetForTests()
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
}

test('transcribeBuffer posts multipart audio and returns trimmed text', async (t) => {
  configure(t)
  global.fetch = async (url, options) => {
    assert.equal(String(url), 'https://voice.example/v1/audio/transcriptions')
    assert.equal(options.headers.Authorization, 'Bearer voice-key')
    assert.ok(options.body instanceof FormData)
    assert.equal(options.body.get('model'), 'primary-model')
    assert.equal(options.body.get('response_format'), 'json')
    return new Response(JSON.stringify({ text: '  hello   world  ' }), { status: 200 })
  }
  const text = await transcribe.transcribeBuffer(Buffer.from('fake audio'), { mimetype: 'audio/ogg; codecs=opus' })
  assert.equal(text, 'hello world')
})

test('transcribeBuffer falls back to the second model after a server error', async (t) => {
  configure(t)
  const models = []
  global.fetch = async (url, options) => {
    const model = options.body.get('model')
    models.push(model)
    if (model === 'primary-model') {
      return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 })
    }
    return new Response(JSON.stringify({ text: 'fallback worked' }), { status: 200 })
  }
  const text = await transcribe.transcribeBuffer(Buffer.from('fake audio'))
  assert.equal(text, 'fallback worked')
  assert.deepEqual(models, ['primary-model', 'fallback-model'])
})

test('transcribeBuffer returns empty string when every model fails', async (t) => {
  configure(t)
  let calls = 0
  global.fetch = async () => {
    calls += 1
    return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500 })
  }
  const text = await transcribe.transcribeBuffer(Buffer.from('fake audio'))
  assert.equal(text, '')
  assert.equal(calls, 2)
})

test('transcribeFor downloads a voice note, caches it and formats a note', async (t) => {
  configure(t)
  let fetches = 0
  global.fetch = async () => {
    fetches += 1
    return new Response(JSON.stringify({ text: 'what time is it' }), { status: 200 })
  }
  transcribe._setDownloaderForTests(async () => (async function* generate() {
    yield Buffer.from('ogg-part-1')
    yield Buffer.from('ogg-part-2')
  })())
  const raw = {
    key: { id: 'AUDIO-1' },
    message: {
      audioMessage: {
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        mediaKey: 'k',
        url: 'https://media.example/audio',
      },
    },
  }
  const note = await transcribe.transcribeFor(raw)
  assert.equal(note, '[The user sent a voice note; a speech-to-text model heard: "what time is it"]')
  const cached = await transcribe.transcribeFor(raw)
  assert.equal(cached, note)
  assert.equal(fetches, 1)
})

test('transcribeFor handles quoted voice notes and reports failures clearly', async (t) => {
  configure(t)
  global.fetch = async () => new Response(JSON.stringify({ text: 'quoted words' }), { status: 200 })
  transcribe._setDownloaderForTests(async () => (async function* generate() {
    yield Buffer.from('quoted audio')
  })())
  const quoted = {
    message: { audioMessage: { mimetype: 'audio/ogg', mediaKey: 'k', url: 'https://media.example/audio' } },
    key: { id: 'QUOTED-1' },
  }
  const note = await transcribe.transcribeFor({ message: {}, key: { id: 'OUTER' }, quoted })
  assert.equal(note, '[The user is replying to a voice note; a speech-to-text model heard: "quoted words"]')

  transcribe._resetForTests()
  global.fetch = async () => new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 })
  transcribe._setDownloaderForTests(async () => (async function* generate() {
    yield Buffer.from('more audio')
  })())
  const failed = await transcribe.transcribeFor({
    key: { id: 'AUDIO-2' },
    message: { audioMessage: { mimetype: 'audio/ogg', mediaKey: 'k', url: 'https://media.example/audio' } },
  })
  assert.match(failed, /could not be transcribed right now/)
  assert.match(failed, /ask them to type the message or resend the voice note/)
})

test('AI_VOICE=off disables transcription', async (t) => {
  configure(t, { AI_VOICE: 'off' })
  assert.equal(transcribe.enabled(), false)
  const note = await transcribe.transcribeFor({
    key: { id: 'AUDIO-3' },
    message: { audioMessage: { mimetype: 'audio/ogg', mediaKey: 'k', url: 'https://media.example/audio' } },
  })
  assert.equal(note, '')
})
