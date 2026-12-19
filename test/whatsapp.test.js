'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  extractMessage,
  identitiesOf,
  isAddressedToBot,
  chunkText,
  splitReply,
  bareNumber,
} = require('../src/whatsapp')

const BOT = '2348000000001'
const OWNER = '2348012345678'
const GROUP = '120363000000000000@g.us'
const sock = { user: { id: `${BOT}:7@s.whatsapp.net` } }

function dmRaw(text, id = 'DM1', extraKey = {}) {
  return {
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id, ...extraKey },
    message: { conversation: text },
    pushName: 'Owner',
  }
}

test('bareNumber extracts phone digits from JIDs', () => {
  assert.equal(bareNumber('2348012345678:12@s.whatsapp.net'), '2348012345678')
  assert.equal(bareNumber('120363000000000000@g.us'), '120363000000000000')
  assert.equal(bareNumber(''), '')
})

test('extractMessage parses a direct text message', () => {
  const extracted = extractMessage(dmRaw('hello'))
  assert.ok(extracted)
  assert.equal(extracted.chat, `${OWNER}@s.whatsapp.net`)
  assert.equal(extracted.isGroup, false)
  assert.equal(extracted.text, 'hello')
  assert.equal(extracted.type, 'conversation')
  assert.equal(extracted.senderNumber, OWNER)
  assert.equal(extracted.senderName, 'Owner')
})

test('extractMessage ignores own messages, protocol messages and reactions', () => {
  assert.equal(extractMessage({ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: true, id: 'X' }, message: { conversation: 'hi' } }), null)
  assert.equal(extractMessage({ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'X' }, message: { protocolMessage: { type: 0 } } }), null)
  assert.equal(extractMessage({ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'X' }, message: { reactionMessage: { text: '👍' } } }), null)
  assert.equal(extractMessage({ key: {}, message: { conversation: 'hi' } }), null)
})

test('extractMessage parses group messages with mentions and a quote', () => {
  const raw = {
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'G1' },
    message: {
      extendedTextMessage: {
        text: `hey @${BOT}`,
        contextInfo: {
          mentionedJid: [`${BOT}@s.whatsapp.net`],
          stanzaId: 'Q1',
          participant: '2348099999999@s.whatsapp.net',
          quotedMessage: { conversation: 'earlier message' },
        },
      },
    },
    pushName: 'Ada',
  }
  const extracted = extractMessage(raw)
  assert.ok(extracted)
  assert.equal(extracted.isGroup, true)
  assert.equal(extracted.text, `hey @${BOT}`)
  assert.deepEqual(extracted.mentions, [`${BOT}@s.whatsapp.net`])
  assert.equal(extracted.quoted.text, 'earlier message')
  assert.equal(extracted.quoted.key.id, 'Q1')
  assert.equal(extracted.quoted.participant, '2348099999999@s.whatsapp.net')
  assert.equal(isAddressedToBot(sock, extracted), true)
})

test('isAddressedToBot recognizes mentions, quoted replies and @number text', () => {
  const mention = extractMessage({
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'G2' },
    message: { extendedTextMessage: { text: 'yo', contextInfo: { mentionedJid: [`${BOT}@s.whatsapp.net`] } } },
  })
  assert.equal(isAddressedToBot(sock, mention), true)

  const quotedReply = extractMessage({
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'G3' },
    message: {
      extendedTextMessage: {
        text: 'yes',
        contextInfo: { quotedMessage: { conversation: 'bot message' }, participant: `${BOT}@s.whatsapp.net`, stanzaId: 'Q2' },
      },
    },
  })
  assert.equal(isAddressedToBot(sock, quotedReply), true)

  const plain = extractMessage({
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'G4' },
    message: { conversation: 'just chatting' },
  })
  assert.equal(isAddressedToBot(sock, plain), false)

  const handleText = extractMessage({
    key: { remoteJid: GROUP, participant: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'G5' },
    message: { conversation: `@${BOT} hello` },
  })
  assert.equal(isAddressedToBot(sock, handleText), true)
})

test('identitiesOf finds phone numbers from senderPn in lid chats', () => {
  const raw = {
    key: {
      remoteJid: '123456789012345@lid',
      senderPn: `${OWNER}@s.whatsapp.net`,
      fromMe: false,
      id: 'L1',
    },
    message: { conversation: 'hi' },
  }
  const extracted = extractMessage(raw)
  const numbers = identitiesOf(raw, extracted)
  assert.ok(numbers.has(OWNER))
})

test('extractMessage parses image captions, stickers and voice notes', () => {
  const image = extractMessage({
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'I1' },
    message: { imageMessage: { caption: 'what is this?', mimetype: 'image/jpeg', url: 'https://media', mediaKey: 'k' } },
  })
  assert.equal(image.text, 'what is this?')
  assert.equal(image.type, 'imageMessage')
  assert.ok(image.image)

  const sticker = extractMessage({
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'S1' },
    message: { stickerMessage: { mimetype: 'image/webp', url: 'https://media', mediaKey: 'k' } },
  })
  assert.ok(sticker.sticker)
  assert.equal(sticker.text, '')

  const voice = extractMessage({
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'V1' },
    message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, url: 'https://media', mediaKey: 'k' } },
  })
  assert.ok(voice.audio)
  assert.equal(voice.type, 'audioMessage')
})

test('extractMessage unwraps ephemeral and view-once containers', () => {
  const ephemeral = extractMessage({
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'E1' },
    message: { ephemeralMessage: { message: { conversation: 'secret' } } },
  })
  assert.equal(ephemeral.text, 'secret')

  const viewOnce = extractMessage({
    key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'E2' },
    message: {
      viewOnceMessageV2: {
        message: { imageMessage: { caption: 'once', mimetype: 'image/jpeg', url: 'https://media', mediaKey: 'k' } },
      },
    },
  })
  assert.equal(viewOnce.text, 'once')
  assert.ok(viewOnce.image)
})

test('chunkText splits long replies without losing words', () => {
  const long = 'word '.repeat(3000).trim()
  const chunks = chunkText(long, 1000)
  assert.ok(chunks.length > 1)
  for (const chunk of chunks) assert.ok(chunk.length <= 1000)
  assert.equal(chunks.join(' ').replace(/\s+/g, ' '), long.replace(/\s+/g, ' '))
  assert.deepEqual(chunkText('  hello  '), ['hello'])
  assert.deepEqual(chunkText(''), [])
})


test('splitReply keeps short replies whole and splits long ones into short pieces', () => {
  assert.deepEqual(splitReply('short reply', 100), ['short reply'])
  assert.deepEqual(splitReply('', 100), [])

  const text = [
    'First paragraph.',
    'Second paragraph is longer than the limit and has two sentences in it. Here is the second sentence of that paragraph.',
    'Third paragraph.',
  ].join('\n\n')
  const pieces = splitReply(text, 80)
  assert.ok(pieces.length > 1)
  assert.ok(pieces.every((piece) => piece.length <= 80))
  assert.equal(pieces.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '))

  const withCode = `Here is code:\n\n\`\`\`\nconst a = 1;\nconst b = 2;\n\`\`\`\n\nThat is all.`
  const codePieces = splitReply(withCode, 60)
  assert.ok(codePieces.some((piece) => piece.includes('const a = 1;') && piece.includes('const b = 2;')))
  assert.ok(codePieces.every((piece) => piece.length <= 60))
})
