'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const sharp = require('sharp')

const imageFetch = require('../src/imageFetch')
const { buildConfig } = require('../src/config')
const { Agent, buildSystemPrompt, parsePictureToken } = require('../src/agent')

const BOT = '2348000000001'
const OWNER = '2348012345678'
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

function fakeSock() {
  const sent = []
  const presence = []
  return {
    user: { id: `${BOT}:3@s.whatsapp.net` },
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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

function imageResponse(buffer, type = 'image/png') {
  return new Response(buffer, {
    status: 200,
    headers: { 'content-type': type },
  })
}

async function pngBuffer(width = 320, height = 220, alpha = false) {
  const channels = alpha ? 4 : 3
  return sharp({
    create: {
      width,
      height,
      channels,
      background: alpha
        ? { r: 30, g: 140, b: 210, alpha: 0.5 }
        : { r: 30, g: 140, b: 210 },
    },
  }).png().toBuffer()
}

test('image request resolution follows quoted text, links, vision notes and recent chat', () => {
  const explicit = imageFetch.resolveImageRequest({ query: 'a lion' })
  assert.equal(explicit.query, 'a lion')

  const quotedLink = imageFetch.resolveImageRequest({
    query: '',
    text: 'I want a picture from this',
    quotedText: 'https://en.wikipedia.org/wiki/Lion',
  })
  assert.equal(quotedLink.pageUrl, 'https://en.wikipedia.org/wiki/Lion')
  assert.equal(quotedLink.query, 'Lion')

  const bareLink = imageFetch.resolveImageRequest({ query: 'en.wikipedia.org/wiki/Lion' })
  assert.equal(bareLink.pageUrl, 'https://en.wikipedia.org/wiki/Lion')
  assert.equal(bareLink.query, 'Lion')

  const quotedText = imageFetch.resolveImageRequest({
    query: 'this',
    text: 'get a picture from this',
    userPrompt: 'Replying to this message:\n"""The Eiffel Tower is a wrought-iron lattice tower in Paris."""\n\nget a picture from this',
  })
  assert.equal(quotedText.query, 'The Eiffel Tower is a wrought-iron lattice tower in Paris')

  const visionNote = imageFetch.resolveImageRequest({
    query: '',
    text: 'I want a picture from this',
    userPrompt: '[Image (replied); a vision model saw it: A red double-decker bus on a London street]\n\nI want a picture from this',
  })
  assert.equal(visionNote.query, 'A red double-decker bus on a London street')

  const explain = imageFetch.resolveImageRequest({
    query: '',
    text: 'Explain black holes simply',
  })
  assert.equal(explain.query, 'Explain black holes simply')
  assert.equal(imageFetch.searchTerms(explain.query), 'black holes')

  const history = imageFetch.resolveImageRequest({
    query: '',
    text: 'get a picture of this',
    history: [{ role: 'assistant', content: 'Photosynthesis converts light into chemical energy.' }],
  })
  assert.equal(history.query, 'Photosynthesis converts light into chemical energy')

  const historyLink = imageFetch.resolveImageRequest({
    query: '',
    text: 'I want a picture from this',
    history: [{ role: 'assistant', content: 'Here is the page https://en.wikipedia.org/wiki/Lion' }],
  })
  assert.equal(historyLink.pageUrl, 'https://en.wikipedia.org/wiki/Lion')
  assert.equal(historyLink.query, 'Lion')
})

test('parsePictureToken extracts a picture tag and leaves the reply text', () => {
  assert.deepEqual(parsePictureToken('[picture: lion]'), { query: 'lion', text: '' })
  assert.deepEqual(parsePictureToken(''), null)
  assert.deepEqual(parsePictureToken('nothing here'), null)
  assert.deepEqual(parsePictureToken('Here is a lion.\n[picture: lion]'), { query: 'lion', text: 'Here is a lion.' })
  assert.deepEqual(parsePictureToken('Look: [picture: https://example.com/lion]'), { query: 'https://example.com/lion', text: 'Look:' })
  assert.deepEqual(parsePictureToken('[picture]'), { query: '', text: '' })
})

test('extractPageImages reads Open Graph, article and JSON-LD images safely', async () => {
  const html = `<!doctype html><html><head>
    <title>Lions | Example</title>
    <meta property="og:title" content="Lions of the savanna">
    <meta property="og:image" content="https://cdn.example.com/og-lion.jpg">
    <meta name="twitter:image" content="/images/twitter-lion.jpg">
    <link rel="icon" href="/favicon.ico">
    <script type="application/ld+json">{"@type":"Article","image":[{"url":"https://cdn.example.com/ld-lion.jpg"}]}</script>
  </head><body>
    <img src="data:image/png;base64,AAAA" alt="inline junk">
    <img src="/images/small.gif" width="20" height="20" alt="tiny">
    <img src="https://cdn.example.com/hero-lion.jpg" width="1200" height="800" alt="A lion resting in grass">
    <img src="https://cdn.example.com/favicon.ico" width="600" height="600" alt="junk">
  </body></html>`
  const requests = []
  const fetchImpl = async (url) => {
    requests.push(url)
    return htmlResponse(html)
  }
  const fetcher = imageFetch.createImageFetcher({
    config: { imageFetch: { enabled: true, timeoutMs: 5000 } },
    fetchImpl,
  })
  const page = await fetcher.extractPageImages('https://example.com/wild/lions', { query: 'lion' })
  assert.equal(page.pageTitle, 'Lions of the savanna')
  assert.equal(page.pageUrl, 'https://example.com/wild/lions')
  const urls = page.candidates.map((item) => item.url)
  assert.ok(urls.includes('https://cdn.example.com/og-lion.jpg'))
  assert.ok(urls.includes('https://example.com/images/twitter-lion.jpg'))
  assert.ok(urls.includes('https://cdn.example.com/ld-lion.jpg'))
  assert.ok(urls.includes('https://cdn.example.com/hero-lion.jpg'))
  assert.ok(!urls.some((url) => /favicon|small\.gif|data:image/.test(url)))
  const ranked = imageFetch.rankCandidates(page.candidates, { searchQuery: 'lion' })
  assert.equal(ranked[0].url, 'https://cdn.example.com/og-lion.jpg')

  const redirectFetcher = imageFetch.createImageFetcher({
    config: { imageFetch: { enabled: true, timeoutMs: 5000 } },
    fetchImpl: async () => new Response('', {
      status: 302,
      headers: { location: 'http://127.0.0.1/private.html' },
    }),
  })
  const redirect = await redirectFetcher.extractPageImages('https://example.com/start')
    .then(() => 'opened', (err) => err.message)
  assert.match(redirect, /redirect|public/i)
})

test('findImage downloads, validates and credits a real search picture', async () => {
  const sourcePng = await pngBuffer(360, 240)
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.startsWith('https://api.openverse.org/')) {
      return jsonResponse({
        results: [{
          title: 'A lion in the savanna',
          url: 'https://images.example.com/lion.png',
          thumbnail: 'https://images.example.com/lion-thumb.png',
          width: 360,
          height: 240,
          source: 'flickr',
          foreign_landing_url: 'https://flickr.com/photos/example/123',
          creator: 'Jane Doe',
          license: 'by-sa',
          license_version: '4.0',
        }],
      })
    }
    if (target.startsWith('https://commons.wikimedia.org/') || target.startsWith('https://en.wikipedia.org/')) {
      return jsonResponse({ query: { pages: {} } })
    }
    if (target === 'https://images.example.com/lion.png') return imageResponse(sourcePng)
    return new Response('not found', { status: 404 })
  }
  const fetcher = imageFetch.createImageFetcher({
    config: { imageFetch: { enabled: true, timeoutMs: 5000 } },
    fetchImpl,
  })
  const result = await fetcher.findImage({ query: 'lion savanna' })
  assert.equal(result.title, 'A lion in the savanna')
  assert.equal(result.provider, 'openverse')
  assert.equal(result.mimetype, 'image/jpeg')
  assert.equal(result.buffer.subarray(0, 2).toString('hex'), 'ffd8')
  assert.equal(result.width, 360)
  assert.equal(result.height, 240)
  assert.match(result.caption, /Jane Doe/)
  assert.match(result.caption, /Flickr/)
  assert.match(result.caption, /CC BY-SA 4\.0/)
  assert.equal(result.sourceUrl, 'https://flickr.com/photos/example/123')
})

test('findImage takes a picture from a shared page and ignores private image URLs', async () => {
  const sourcePng = await pngBuffer(400, 300)
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.startsWith('https://api.openverse.org/')) return jsonResponse({ results: [] })
    if (target.startsWith('https://commons.wikimedia.org/')) return jsonResponse({ query: { pages: {} } })
    if (target.startsWith('https://en.wikipedia.org/')) return jsonResponse({ query: { pages: {} } })
    if (target === 'https://example.com/articles/lion') {
      return htmlResponse('<html><head><meta property="og:title" content="Lion facts"><meta property="og:image" content="/images/lion.jpg"></head><body></body></html>')
    }
    if (target === 'https://example.com/images/lion.jpg') return imageResponse(sourcePng)
    return new Response('not found', { status: 404 })
  }
  const fetcher = imageFetch.createImageFetcher({
    config: { imageFetch: { enabled: true, timeoutMs: 5000 } },
    fetchImpl,
  })
  const pageResult = await fetcher.findImage({ url: 'https://example.com/articles/lion' })
  assert.equal(pageResult.provider, 'page')
  assert.equal(pageResult.title, 'Lion facts')
  assert.equal(pageResult.sourceUrl, 'https://example.com/articles/lion')
  assert.equal(pageResult.caption, 'Source: example.com')
  assert.equal(pageResult.mimetype, 'image/jpeg')

  const blockedFetch = async (url) => {
    const target = String(url)
    if (target.startsWith('https://api.openverse.org/')) {
      return jsonResponse({
        results: [{
          title: 'Private picture',
          url: 'http://127.0.0.1/private.png',
          source: 'flickr',
        }],
      })
    }
    if (target.startsWith('https://commons.wikimedia.org/') || target.startsWith('https://en.wikipedia.org/')) {
      return jsonResponse({ query: { pages: {} } })
    }
    throw new Error(`unexpected fetch ${target}`)
  }
  const blocked = imageFetch.createImageFetcher({
    config: { imageFetch: { enabled: true, timeoutMs: 5000 } },
    fetchImpl: blockedFetch,
  })
  await assert.rejects(
    blocked.findImage({ query: 'private test' }),
    /no usable picture found|no picture found/,
  )
})

test('prepareImage rejects tiny images, flattens alpha and respects the max side', async () => {
  const tiny = await pngBuffer(80, 80)
  await assert.rejects(imageFetch.prepareImage(tiny), /too small/i)

  const transparent = await pngBuffer(1200, 800, true)
  const prepared = await imageFetch.prepareImage(transparent, { maxSide: 512 })
  assert.equal(prepared.mimetype, 'image/jpeg')
  assert.equal(prepared.buffer.subarray(0, 2).toString('hex'), 'ffd8')
  assert.equal(prepared.width, 512)
  assert.ok(prepared.height <= 512)
  const meta = await sharp(prepared.buffer).metadata()
  assert.equal(meta.hasAlpha, false)
  assert.equal(meta.width, 512)
  assert.ok(meta.height <= 512)
})

test('system prompt mentions picture tags only when picture fetching is enabled', () => {
  const on = buildSystemPrompt({ config: makeConfig(), isGroup: false, stickersCount: 0 })
  assert.match(on, /\[picture: short specific search query\]/)
  assert.match(on, /I want a picture from this/)
  const off = buildSystemPrompt({ config: makeConfig({ AI_IMAGE_FETCH: 'off' }), isGroup: false, stickersCount: 0 })
  assert.doesNotMatch(off, /\[picture: short specific search query\]/)
})

test('a picture tag sends a fetched real picture with attribution', async () => {
  const jpeg = await sharp({
    create: { width: 320, height: 220, channels: 3, background: { r: 200, g: 80, b: 40 } },
  }).jpeg().toBuffer()
  const calls = []
  const images = {
    enabled: true,
    async findImage(args) {
      calls.push(args)
      return {
        buffer: jpeg,
        mimetype: 'image/jpeg',
        title: 'Lion',
        source: 'Wikimedia Commons',
        caption: 'Image: Jane Doe / Wikimedia Commons (CC BY-SA 4.0)',
      }
    },
  }
  const history = memoryHistory()
  const fetchImpl = makeFetch('Here is a lion.\n[picture: lion]')
  const agent = new Agent({
    config: makeConfig(),
    history,
    fetchImpl,
    transcribeImpl: silentTranscribe,
    images,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle({
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'pic-1' },
    message: { conversation: 'get a picture of a lion' },
    pushName: 'Owner',
  }, sock)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].query, 'lion')
  assert.equal(calls[0].text, 'get a picture of a lion')
  assert.equal(sock.sent.length, 2)
  assert.equal(sock.sent[0].content.text, 'Here is a lion.')
  assert.ok(Buffer.isBuffer(sock.sent[1].content.image))
  assert.equal(sock.sent[1].content.mimetype, 'image/jpeg')
  assert.equal(sock.sent[1].content.caption, 'Image: Jane Doe / Wikimedia Commons (CC BY-SA 4.0)')
  assert.equal(sock.sent[1].options, undefined)
  assert.deepEqual(history.get(DM_CHAT), [
    { role: 'user', content: 'get a picture of a lion' },
    { role: 'assistant', content: 'Here is a lion.\n[sent a real picture: Lion]' },
  ])
})

test('a picture tag alone sends the image as the reply and receives quoted context', async () => {
  const jpeg = await sharp({
    create: { width: 320, height: 220, channels: 3, background: { r: 40, g: 120, b: 180 } },
  }).jpeg().toBuffer()
  const calls = []
  const images = {
    enabled: true,
    async findImage(args) {
      calls.push(args)
      return {
        buffer: jpeg,
        mimetype: 'image/jpeg',
        title: 'Eiffel Tower',
        source: 'Wikipedia',
        caption: 'Image: Wikipedia',
      }
    },
  }
  const fetchImpl = makeFetch('[picture: this]')
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    images,
    log: () => {},
  })
  const sock = fakeSock()
  const raw = {
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'pic-2' },
    message: {
      extendedTextMessage: {
        text: 'I want a picture from this',
        contextInfo: {
          stanzaId: 'quote-1',
          participant: `${OWNER}@s.whatsapp.net`,
          quotedMessage: { conversation: 'https://en.wikipedia.org/wiki/Eiffel_Tower' },
        },
      },
    },
    pushName: 'Owner',
  }
  await agent.handle(raw, sock)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].query, 'this')
  assert.equal(calls[0].quotedText, 'https://en.wikipedia.org/wiki/Eiffel_Tower')
  assert.equal(sock.sent.length, 1)
  assert.ok(Buffer.isBuffer(sock.sent[0].content.image))
  assert.equal(sock.sent[0].options.quoted, raw)
  assert.equal(sock.sent[0].content.caption, 'Image: Wikipedia')
})

test('a failed picture fetch gets a short honest reply', async () => {
  const images = { enabled: true, async findImage() { throw new Error('no picture found') } }
  const history = memoryHistory()
  const agent = new Agent({
    config: makeConfig(),
    history,
    fetchImpl: makeFetch('[picture: nonexistent thing]'),
    transcribeImpl: silentTranscribe,
    images,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle({
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'pic-3' },
    message: { conversation: 'get a picture of nonexistent thing' },
    pushName: 'Owner',
  }, sock)

  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].content.text, "I couldn't find a real picture for that right now.")
  assert.equal(history.get(DM_CHAT).at(-1).content, '[could not fetch a picture]')
})

test('.image command fetches and sends a picture without calling the model', async () => {
  const jpeg = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 10, g: 70, b: 150 } },
  }).jpeg().toBuffer()
  const calls = []
  const images = {
    enabled: true,
    async findImage(args) {
      calls.push(args)
      return {
        buffer: jpeg,
        mimetype: 'image/jpeg',
        title: 'Lion',
        source: 'Wikimedia Commons',
        caption: 'Image: Jane Doe / Wikimedia Commons (CC BY-SA 4.0)',
      }
    },
  }
  const fetchImpl = makeFetch('unused')
  const agent = new Agent({
    config: makeConfig(),
    history: memoryHistory(),
    fetchImpl,
    transcribeImpl: silentTranscribe,
    images,
    log: () => {},
  })
  const sock = fakeSock()
  await agent.handle({
    key: { remoteJid: DM_CHAT, fromMe: false, id: 'pic-cmd' },
    message: { conversation: '.image lion' },
    pushName: 'Owner',
  }, sock)

  assert.equal(fetchImpl.calls.length, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].query, 'lion')
  assert.equal(sock.sent.length, 1)
  assert.ok(Buffer.isBuffer(sock.sent[0].content.image))
  assert.equal(sock.sent[0].content.caption, 'Image: Jane Doe / Wikimedia Commons (CC BY-SA 4.0)')
  assert.ok(sock.sent[0].options.quoted)
})
