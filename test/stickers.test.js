'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { StickerLibrary, parseTags } = require('../src/stickers')

async function tmpDir() {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), 'stickers-'))
}

test('parseTags cleans model output into short lowercase tags', () => {
  assert.deepEqual(
    parseTags('Cute, cat, #happy, 1. anime, cute, 2 words here'),
    ['cute', 'cat', 'happy', 'anime', 'words here'],
  )
  assert.deepEqual(parseTags(''), [])
})

test('sticker library saves, dedupes, prunes and reloads', async () => {
  const dir = await tmpDir()
  const lib = new StickerLibrary({ dir, max: 2, tags: false, log: () => {} })
  await lib.load()

  const first = await lib.saveBuffer(Buffer.alloc(200, 1))
  const second = await lib.saveBuffer(Buffer.alloc(200, 2))
  assert.ok(first && second)
  assert.equal(await lib.saveBuffer(Buffer.alloc(200, 1)).then((entry) => entry.id), first.id)
  assert.equal(lib.count(), 2)

  await lib.saveBuffer(Buffer.alloc(200, 3))
  assert.equal(lib.count(), 2)

  const reloaded = new StickerLibrary({ dir, max: 2, tags: false, log: () => {} })
  await reloaded.load()
  assert.equal(reloaded.count(), 2)
  assert.ok(!reloaded.list().some((entry) => entry.id === first.id))
})

test('pick prefers matching tags and falls back to the whole library', async () => {
  const lib = new StickerLibrary({ dir: await tmpDir(), max: 10, tags: false, log: () => {} })
  lib.index = [
    { id: 'a', file: 'a.webp', tags: ['cute', 'cat'], source: 'dm' },
    { id: 'b', file: 'b.webp', tags: ['dog'], source: 'group' },
  ]
  assert.equal(lib.pick('cute cat').id, 'a')
  assert.equal(lib.pick('dog').id, 'b')
  assert.ok(['a', 'b'].includes(lib.pick('no match at all').id))
})

test('send posts a sticker buffer and remembers the last sticker per chat', async () => {
  const dir = await tmpDir()
  const lib = new StickerLibrary({ dir, max: 10, tags: false, log: () => {} })
  await lib.load()
  await lib.saveBuffer(Buffer.alloc(256, 7))
  const sent = []
  const sock = {
    async sendMessage(jid, content, options) {
      sent.push({ jid, content, options })
      return { key: { id: 'sent' } }
    },
  }
  const ok = await lib.send(sock, '123@s.whatsapp.net', '', { key: { id: 'orig' } })
  assert.equal(ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].jid, '123@s.whatsapp.net')
  assert.ok(Buffer.isBuffer(sent[0].content.sticker))
  assert.equal(sent[0].content.mimetype, 'image/webp')
  assert.deepEqual(sent[0].options, { quoted: { key: { id: 'orig' } } })
  assert.equal(lib.lastSent.get('123@s.whatsapp.net'), lib.index[0].id)
})

test('saveBuffer asks the vision model for tags when enabled', async () => {
  const dir = await tmpDir()
  const fakeSharp = () => ({ png: () => ({ toBuffer: async () => Buffer.from('png-bytes') }) })
  const fetchImpl = async (url, options) => {
    assert.equal(url, 'https://ai.example/v1/chat/completions')
    const body = JSON.parse(options.body)
    assert.equal(body.model, 'vision-model')
    const imagePart = body.messages[0].content.find((part) => part.type === 'image_url')
    assert.ok(imagePart.image_url.url.startsWith('data:image/png;base64,'))
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'cute, cat, happy' } }],
    }), { status: 200 })
  }
  const config = {
    provider: {
      baseUrl: 'https://ai.example/v1',
      apiKey: 'test-key',
      visionModel: 'vision-model',
    },
  }
  const lib = new StickerLibrary({
    dir,
    max: 10,
    tags: true,
    config,
    sharp: fakeSharp,
    fetchImpl,
    log: () => {},
  })
  await lib.load()
  const entry = await lib.saveBuffer(Buffer.alloc(200, 9))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(entry.tags, ['cute', 'cat', 'happy'])
})
