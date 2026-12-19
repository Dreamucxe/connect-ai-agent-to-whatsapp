'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { buildConfig } = require('../src/config')
const { Agent, buildSystemPrompt, parseStickerToken } = require('../src/agent')

const BOT = '2348000000001'
const OWNER = '2348012345678'
const STRANGER = '2348099999999'
const GROUP = '120363000000000000@g.us'
const DM_CHAT = `${OWNER}@s.whatsapp.net`

const silentTranscribe = { remember() {}, transcribeFor: async () => '' }

function makeConfig(overrides = {}) {
  return buildConfig({
    OWNER_NUMBER: OWNER,
    AI_API_KEY: 'test-key',
    AI_BASE_URL: 'https://ai.example/v1',
    AI_MODEL: 'test-model',
    AI_VOICE: 'off',
    BURST_WAIT_MS: '0',
    ...overrides,
  })
}

function memoryHistory(limit = 20) {
  const chats = new Map()
  return {
    entries(chat) { return chats.get(chat) || [] },
    get(chat) { return (chats.get(chat) || []).map((entry) => ({ ...entry })) },
    append(chat, role, content) {
      const list = chats.get(chat) || []
      list.push({ role, content })
      while (list.length > limit) list.shift()
      chats.set(chat, list)
    },
    reset(chat) { chats.delete(chat) },
    chatCount() { return chats.size },
  }
}

function makeFetch(reply) {
  const calls = []
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body)
    calls.push({ url: String(url), body, headers: options.headers })
    const content = typeof reply === 'function' ? reply(body) : reply
    if (content instanceof Response) return content
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function fakeSock(id = BOT) {
  const sent = []
  const presence = []
  return {
    user: { id: `${id}:3@s.whatsapp.net` },
    sent,
    presence,
    async sendMessage(jid, content, options) {
      sent.push({ jid, content, options })
      return { key: { id: `sent-${sent.length}` } }
    },
    async sendPresenceUpdate(type, jid) {
      presence.push({ type, jid })
    },
  }
}

function dmRaw(text, id, remoteJid = DM_CHAT) {
  return {
    key: { remoteJid, fromMe: false, id },
    message: { conversation: text },
    pushName: 'Owner',
  }
}

function groupRaw(text, id, { mention = false, participant = OWNER, quoted = false } = {}) {
  const contextInfo = {}
  if (mention) contextInfo.mentionedJid = [`${BOT}@s.whatsapp.net`]
  if (quoted) {
    contextInfo.quotedMessage = { conversation: 'bot said this' }
    contextInfo.participant = `${BOT}@s.whatsapp.net`
    contextInfo.stanzaId = 'Q1'
  }
  return {
    key: { remoteJid: GROUP, participant: `${participant}@s.whatsapp.net`, fromMe: false, id },
    message: { extendedTextMessage: { text, contextInfo } },
    pushName: 'Ada',
  }
}

test('replies to the owner in a DM and records history', async () => {
  const config = makeConfig()
  const history = memoryHistory()
  const fetchImpl = makeFetch('Hello back!')
  const agent = new Agent({ config, history, fetchImpl, transcribeImpl: silentTranscribe, log: () => {} })
  const sock = fakeSock()

  await agent.handle(dmRaw('hello', 'dm-1'), sock)

  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].url, 'https://ai.example/v1/chat/completions')
  assert.equal(fetchImpl.calls[0].body.model, 'test-model')
  assert.equal(fetchImpl.calls[0].body.messages[0].role, 'system')
  assert.equal(fetchImpl.calls[0].body.messages.at(-1).content, 'hello')
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].jid, DM_CHAT)
  assert.equal(sock.sent[0].content.text, 'Hello back!')
  assert.deepEqual(history.entries(DM_CHAT), [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'Hello back!' },
  ])
  assert.deepEqual(sock.presence.map((item) => item.type), ['composing', 'paused'], 'auto typing is on by default')

  await agent.handle(dmRaw('second question', 'dm-2'), sock)
  const messages = fetchImpl.calls[1].body.messages
  assert.deepEqual(messages.slice(1), [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'Hello back!' },
    { role: 'user', content: 'second question' },
  ])
})

test('ignores strangers and duplicate message ids', async () => {
  const fetchImpl = makeFetch('should not be used')
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()

  await agent.handle(dmRaw('hi', 'stranger-1', `${STRANGER}@s.whatsapp.net`), sock)
  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(sock.sent.length, 0)

  await agent.handle(dmRaw('hello', 'dup-1'), sock)
  await agent.handle(dmRaw('hello again', 'dup-1'), sock)
  assert.equal(fetchImpl.calls.length, 1)
})

test('allowlist mode answers listed non-owner numbers', async () => {
  const config = makeConfig({ AI_ACCESS: 'allowlist', AI_ALLOWED_NUMBERS: STRANGER })
  const fetchImpl = makeFetch('allowed!')
  const agent = new Agent({ config, history: memoryHistory(), fetchImpl, transcribeImpl: silentTranscribe, log: () => {} })
  const sock = fakeSock()

  await agent.handle(dmRaw('hi', 'allow-1', `${STRANGER}@s.whatsapp.net`), sock)
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.text, 'allowed!')
})

test('groups need a mention or a reply to the bot by default', async () => {
  const fetchImpl = makeFetch('group reply')
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()

  await agent.handle(groupRaw('hello everyone', 'g-1'), sock)
  assert.equal(fetchImpl.calls.length, 0)

  await agent.handle(groupRaw('hey bot', 'g-2', { mention: true }), sock)
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(fetchImpl.calls[0].body.messages.at(-1).content, '[Ada]: hey bot')

  await agent.handle(groupRaw('answer me', 'g-3', { quoted: true }), sock)
  assert.equal(fetchImpl.calls.length, 2)
  assert.equal(sock.sent.length, 2)
  assert.ok(fetchImpl.calls[0].body.messages[0].content.includes('group chat'))
})

test('AI_GROUP_MODE=all answers every message in allowed groups', async () => {
  const fetchImpl = makeFetch('sure')
  const agent = new Agent({
    config: makeConfig({ AI_GROUP_MODE: 'all' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle(groupRaw('no mention needed', 'gall-1'), sock)
  assert.equal(fetchImpl.calls.length, 1)
})

test('group allowlist blocks other groups', async () => {
  const fetchImpl = makeFetch('nope')
  const agent = new Agent({
    config: makeConfig({ AI_GROUP_ALLOWLIST: '120363999999999999@g.us' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  await agent.handle(groupRaw('hi @bot', 'ga-1', { mention: true }), fakeSock())
  assert.equal(fetchImpl.calls.length, 0)
})

test('commands are answered locally without calling the model', async () => {
  const config = makeConfig()
  const history = memoryHistory()
  history.append(DM_CHAT, 'user', 'old')
  const fetchImpl = makeFetch('unused')
  const stickers = { count: () => 3 }
  const agent = new Agent({ config, history, stickers, fetchImpl, transcribeImpl: silentTranscribe, log: () => {} })
  const sock = fakeSock()

  await agent.handle(dmRaw('.ping', 'cmd-1'), sock)
  await agent.handle(dmRaw('.help', 'cmd-2'), sock)
  await agent.handle(dmRaw('.stickers', 'cmd-3'), sock)
  await agent.handle(dmRaw('.id', 'cmd-4'), sock)
  await agent.handle(dmRaw('.reset', 'cmd-5'), sock)

  assert.equal(fetchImpl.calls.length, 0)
  assert.deepEqual(sock.sent.map((item) => item.content.text), [
    'pong',
    agent.helpText(),
    'Shared sticker library: 3 sticker(s).',
    [
      `chat: ${DM_CHAT}`,
      `you: ${DM_CHAT}`,
      `me: ${BOT}:3@s.whatsapp.net`,
      'type: conversation',
    ].join('\n'),
    'Memory cleared for this chat.',
  ])
  assert.equal(history.entries(DM_CHAT).length, 0)
})

test('an unknown command falls through to the model', async () => {
  const fetchImpl = makeFetch('answered')
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle(dmRaw('.whatever please help', 'cmd-unknown'), sock)
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(sock.sent[0].content.text, 'answered')
})

test('a sticker token sends a sticker instead of text', async () => {
  const stickerCalls = []
  const stickers = {
    count: () => 1,
    send: async (sock, jid, query) => {
      stickerCalls.push({ jid, query })
      return true
    },
  }
  const history = memoryHistory()
  const fetchImpl = makeFetch('[sticker: cute cat]')
  const agent = new Agent({ config: makeConfig(), history, stickers, fetchImpl, transcribeImpl: silentTranscribe, log: () => {} })
  const sock = fakeSock()

  await agent.handle(dmRaw('send me a cute sticker', 'st-1'), sock)

  assert.equal(stickerCalls.length, 1)
  assert.equal(stickerCalls[0].jid, DM_CHAT)
  assert.equal(stickerCalls[0].query, 'cute cat')
  assert.equal(sock.sent.length, 0)
  assert.equal(history.entries(DM_CHAT).at(-1).content, '[sent a sticker]')
  assert.ok(fetchImpl.calls[0].body.messages[0].content.includes('shared sticker library'))
})

test('sticker token falls back to text when empty or sending fails', async () => {
  const empty = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    stickers: { count: () => 0 },
    fetchImpl: makeFetch('[sticker]'),
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock1 = fakeSock()
  await empty.handle(dmRaw('sticker please', 'st-2'), sock1)
  assert.equal(sock1.sent[0].content.text, "I don't have any stickers saved yet.")

  const failing = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    stickers: { count: () => 2, send: async () => false },
    fetchImpl: makeFetch('[sticker]'),
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock2 = fakeSock()
  await failing.handle(dmRaw('sticker please', 'st-3'), sock2)
  assert.equal(sock2.sent[0].content.text, "I couldn't send a sticker right now.")
})

test('voice notes are transcribed and passed to the model as text', async () => {
  let seenInput = null
  const transcribeImpl = {
    remember() {},
    async transcribeFor(input) {
      seenInput = input
      return '[The user sent a voice note; a speech-to-text model heard: "good morning"]'
    },
  }
  const fetchImpl = makeFetch('Good morning to you too!')
  const agent = new Agent({
    config: makeConfig({ AI_VOICE: 'on' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle({
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'voice-1' },
    message: {
      audioMessage: {
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        mediaKey: 'k',
        url: 'https://media.example/audio',
      },
    },
    pushName: 'Owner',
  }, sock)

  assert.ok(seenInput)
  assert.ok(seenInput.message.audioMessage)
  const sentToModel = fetchImpl.calls[0].body.messages.at(-1).content
  assert.match(sentToModel, /speech-to-text model heard: "good morning"/)
  assert.equal(sock.sent[0].content.text, 'Good morning to you too!')
})

test('images with vision off produce a clear note and keep the caption', async () => {
  const fetchImpl = makeFetch('I cannot see it')
  const agent = new Agent({
    config: makeConfig({ AI_VISION: 'off' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle({
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'img-1' },
    message: { imageMessage: { caption: 'what is this?', mimetype: 'image/jpeg', url: 'https://media', mediaKey: 'k' } },
  }, sock)

  const sentToModel = fetchImpl.calls[0].body.messages.at(-1).content
  assert.match(sentToModel, /what is this\?/)
  assert.match(sentToModel, /image understanding is turned off/)
})

test('provider errors are logged and answered with a friendly fallback', async () => {
  const logs = []
  const fetchImpl = makeFetch(new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 }))
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: (...args) => logs.push(args.join(' ')),
  })
  const sock = fakeSock()
  await agent.handle(dmRaw('hello', 'err-1'), sock)

  assert.equal(sock.sent.length, 1)
  assert.match(sock.sent[0].content.text, /having trouble thinking right now/)
  assert.ok(logs.some((line) => /provider error 401/.test(line)))
})

test('rate limit blocks a burst and sends one notice', async () => {
  const fetchImpl = makeFetch('ok')
  const agent = new Agent({
    config: makeConfig({ AI_RATE_LIMIT: '1' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle(dmRaw('one', 'rate-1'), sock)
  await agent.handle(dmRaw('two', 'rate-2'), sock)
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(sock.sent.length, 2)
  assert.equal(sock.sent[0].content.text, 'ok')
  assert.match(sock.sent[1].content.text, /Slow down a little/)
})

test('auto typing sends only composing and paused, never recording; SEND_PRESENCE=off disables it', async () => {
  const fetchImpl = makeFetch('hi')
  const on = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await on.handle(dmRaw('hello', 'pres-1'), sock)
  assert.deepEqual(sock.presence.map((item) => item.type), ['composing', 'paused'])
  assert.ok(sock.presence.every((item) => item.jid === DM_CHAT))
  assert.ok(sock.presence.every((item) => item.type !== 'recording'))

  const off = new Agent({
    config: makeConfig({ SEND_PRESENCE: 'off' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const quiet = fakeSock()
  await off.handle(dmRaw('hello', 'pres-2'), quiet)
  assert.equal(quiet.presence.length, 0)
})

test('burst batching answers rapid-fire messages once', async () => {
  const fetchImpl = makeFetch('one answer')
  const history = memoryHistory()
  const agent = new Agent({
    config: makeConfig({ BURST_WAIT_MS: '40', BURST_MAX_WAIT_MS: '200', SEND_PRESENCE: 'off' }),
    history,
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle(dmRaw('hey', 'burst-1'), sock)
  await agent.handle(dmRaw('are you there?', 'burst-2'), sock)
  await agent.handle(dmRaw('quick question', 'burst-3'), sock)
  assert.equal(fetchImpl.calls.length, 0, 'nothing sent before the burst window closes')
  await new Promise((resolve) => setTimeout(resolve, 120))

  assert.equal(fetchImpl.calls.length, 1)
  const sentToModel = fetchImpl.calls[0].body.messages.at(-1).content
  assert.equal(sentToModel, 'hey\nare you there?\nquick question')
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.text, 'one answer')
  assert.deepEqual(history.entries(DM_CHAT), [
    { role: 'user', content: 'hey\nare you there?\nquick question' },
    { role: 'assistant', content: 'one answer' },
  ])
})

test('long replies are split into several short texts', async () => {
  const longReply = [
    'First paragraph is short.',
    'Second paragraph has more detail. It keeps going with another sentence so the reply is definitely longer than one short message.',
    'Third paragraph closes the answer.',
  ].join('\n\n')
  const fetchImpl = makeFetch(longReply)
  const agent = new Agent({
    config: makeConfig({ SPLIT_REPLIES: 'on', SPLIT_MAX_CHARS: '120', SEND_PRESENCE: 'off' }),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle(dmRaw('explain something', 'split-1'), sock)
  assert.ok(sock.sent.length > 1)
  assert.ok(sock.sent.every((item) => item.content.text.length <= 120))
  assert.equal(sock.sent.map((item) => item.content.text).join(' ').replace(/\s+/g, ' '), longReply.replace(/\s+/g, ' '))
  assert.ok(sock.sent[0].options && sock.sent[0].options.quoted, 'first part quotes the message')
  assert.ok(sock.sent.slice(1).every((item) => !item.options || !item.options.quoted), 'only the first part quotes')

  const unsplit = new Agent({
    config: makeConfig({ SPLIT_REPLIES: 'off' }),
    history: memoryHistory(),
    fetchImpl: makeFetch('one long message'),
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  const sock2 = fakeSock()
  await unsplit.handle(dmRaw('hi', 'split-2'), sock2)
  assert.equal(sock2.sent.length, 1)
})

test('group sticker messages are auto-saved in allowed chats', async () => {
  const saved = []
  const stickers = {
    count: () => 0,
    async saveIncoming(content, options) {
      saved.push({ content, options })
      return { id: 'x' }
    },
  }
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    stickers,
    fetchImpl: makeFetch('unused'),
    transcribeImpl: silentTranscribe,
    log: () => {},
  })
  await agent.handle({
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'stk-1' },
    message: { stickerMessage: { mimetype: 'image/webp', url: 'https://media', mediaKey: 'k' } },
  }, fakeSock())
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].options, { source: 'group' })
})

test('buildSystemPrompt adds group and sticker sections only when relevant', () => {
  const config = makeConfig({ AGENT_NAME: 'Nova' })
  const plain = buildSystemPrompt({ config, isGroup: false, stickersCount: 0, now: new Date('2026-01-02T03:04:00Z') })
  assert.match(plain, /You are Nova/)
  assert.match(plain, /Current date and time \(UTC\): 2026-01-02 03:04/)
  assert.doesNotMatch(plain, /group chat/)
  assert.doesNotMatch(plain, /shared sticker library/)

  const group = buildSystemPrompt({ config, isGroup: true, stickersCount: 4 })
  assert.match(group, /group chat/)
  assert.match(group, /4 saved sticker/)

  const custom = buildSystemPrompt({
    config: makeConfig({ AGENT_SYSTEM: 'You are a pirate.' }),
    isGroup: false,
    stickersCount: 0,
  })
  assert.match(custom, /^You are a pirate\./)
})

test('parseStickerToken accepts only exact sticker tokens', () => {
  assert.deepEqual(parseStickerToken('[sticker]'), { query: '' })
  assert.deepEqual(parseStickerToken('  [sticker: cute cat]  '), { query: 'cute cat' })
  assert.equal(parseStickerToken('here is a sticker'), null)
  assert.equal(parseStickerToken('[sticker] plus words'), null)
  assert.equal(parseStickerToken(''), null)
})
