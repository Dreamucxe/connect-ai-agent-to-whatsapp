'use strict'

/**
 * WhatsApp connection and message normalization (Baileys).
 */

const fs = require('fs')
const path = require('path')
const pino = require('pino')
const {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  getContentType,
  downloadContentFromMessage,
} = require('@whiskeysockets/baileys')

const MAX_MEDIA_BYTES = 16 * 1024 * 1024

const HANDLED_TYPES = new Set([
  'conversation',
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'documentMessage',
  'audioMessage',
  'stickerMessage',
  'buttonsResponseMessage',
  'listResponseMessage',
  'templateButtonReplyMessage',
])

function bareNumber(jid) {
  const local = String(jid || '').split('@')[0].split(':')[0]
  return local.replace(/[^0-9]/g, '')
}

function unwrapMessage(message) {
  let current = message
  for (let i = 0; i < 4 && current && typeof current === 'object'; i++) {
    const type = getContentType(current)
    if (type === 'ephemeralMessage') current = current.ephemeralMessage.message
    else if (type === 'viewOnceMessage') current = current.viewOnceMessage.message
    else if (type === 'viewOnceMessageV2') current = current.viewOnceMessageV2.message
    else if (type === 'viewOnceMessageV2Extension') current = current.viewOnceMessageV2Extension.message
    else if (type === 'documentWithCaptionMessage') current = current.documentWithCaptionMessage.message
    else break
    if (!current) return null
  }
  return current
}

function textOf(message, type) {
  const node = message && message[type]
  switch (type) {
    case 'conversation':
      return message.conversation || ''
    case 'extendedTextMessage':
      return (node && node.text) || ''
    case 'imageMessage':
    case 'videoMessage':
    case 'documentMessage':
      return (node && node.caption) || ''
    case 'buttonsResponseMessage':
      return (node && (node.selectedDisplayText || node.selectedButtonId)) || ''
    case 'listResponseMessage':
      return (node && (node.title || (node.singleSelectReply && node.singleSelectReply.selectedRowId))) || ''
    case 'templateButtonReplyMessage':
      return (node && node.selectedDisplayText) || ''
    default:
      return ''
  }
}

function quotedInfo(contextInfo, chat) {
  if (!contextInfo || !contextInfo.quotedMessage) return null
  const inner = unwrapMessage(contextInfo.quotedMessage)
  if (!inner) return null
  const type = getContentType(inner) || ''
  const node = type ? inner[type] : null
  const participant = contextInfo.participant || ''
  return {
    message: inner,
    type,
    text: String(textOf(inner, type) || '').trim(),
    key: {
      remoteJid: chat,
      id: contextInfo.stanzaId || '',
      participant: participant || undefined,
    },
    participant,
    sticker: type === 'stickerMessage' ? node : null,
    image: type === 'imageMessage' ? node : null,
    audio: type === 'audioMessage' ? node : null,
  }
}

/** Turn a raw Baileys message into the small shape the agent works with. */
function extractMessage(raw) {
  if (!raw || !raw.key || !raw.key.remoteJid || raw.key.fromMe) return null
  const message = unwrapMessage(raw.message)
  if (!message) return null
  const type = getContentType(message)
  if (!HANDLED_TYPES.has(type)) return null

  const node = message[type]
  const chat = String(raw.key.remoteJid)
  const isGroup = chat.endsWith('@g.us')
  const senderJid = String(isGroup ? (raw.key.participant || raw.participant || chat) : chat)
  const contextInfo = (node && typeof node === 'object' && node.contextInfo) || null
  const quoted = quotedInfo(contextInfo, chat)
  const text = String(textOf(message, type) || '').trim()

  return {
    raw,
    key: raw.key,
    chat,
    isGroup,
    type,
    text,
    senderJid,
    senderNumber: bareNumber(senderJid),
    senderName: String(raw.pushName || '').trim().slice(0, 80),
    mentions: Array.isArray(contextInfo && contextInfo.mentionedJid) ? contextInfo.mentionedJid : [],
    quoted,
    image: type === 'imageMessage' && node && (node.url || node.directPath) ? node : null,
    sticker: type === 'stickerMessage' && node ? node : null,
    audio: type === 'audioMessage' && node ? node : null,
    isMediaOnly: ['imageMessage', 'videoMessage', 'documentMessage', 'audioMessage', 'stickerMessage'].includes(type) && !text,
  }
}

function identitiesOf(raw, extracted) {
  const out = new Set()
  const add = (jid) => {
    const number = bareNumber(jid)
    if (number) out.add(number)
  }
  add(extracted && extracted.senderJid)
  if (raw && raw.key) {
    add(raw.key.participant)
    add(raw.key.participantPn)
    add(raw.key.senderPn)
    if (!extracted || !extracted.isGroup) add(raw.key.remoteJid)
  }
  add(raw && raw.participant)
  return out
}

function botIds(sock) {
  const ids = new Set()
  const user = (sock && sock.user) || {}
  for (const jid of [user.id, user.lid]) {
    if (!jid) continue
    ids.add(String(jid))
    const number = bareNumber(jid)
    if (number) ids.add(number)
  }
  return ids
}

function isAddressedToBot(sock, extracted) {
  if (!extracted) return false
  const ids = botIds(sock)
  for (const jid of extracted.mentions || []) {
    if (ids.has(String(jid)) || ids.has(bareNumber(jid))) return true
  }
  const quoted = extracted.quoted
  if (quoted && quoted.participant) {
    if (ids.has(String(quoted.participant)) || ids.has(bareNumber(quoted.participant))) return true
  }
  const botNumber = bareNumber(sock && sock.user && sock.user.id)
  if (botNumber && String(extracted.text || '').includes(`@${botNumber}`)) return true
  return false
}

function chunkText(text, max = 3500) {
  const value = String(text || '').trim()
  if (!value) return []
  if (value.length <= max) return [value]
  const chunks = []
  let rest = value
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n\n', max)
    const floor = Math.floor(max * 0.4)
    if (cut < floor) cut = rest.lastIndexOf('\n', max)
    if (cut < floor) cut = rest.lastIndexOf(' ', max)
    if (cut < floor) cut = max
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.filter(Boolean)
}

async function sendText(sock, jid, text, quoted = null) {
  const chunks = chunkText(text)
  let last = null
  for (const chunk of chunks) {
    const options = quoted ? { quoted } : undefined
    last = await sock.sendMessage(jid, { text: chunk }, options)
  }
  return last
}

async function downloadMedia(content, type, { maxBytes = MAX_MEDIA_BYTES } = {}) {
  const stream = await downloadContentFromMessage(content, type)
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) throw new Error(`${type} is too large`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

const FATAL_CODES = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
  DisconnectReason.connectionReplaced,
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
])

/**
 * Owns the Baileys socket, authentication, QR/pairing output and reconnects.
 */
function createSocketManager({
  config,
  onMessage,
  onOpen,
  onQr,
  onPairingCode,
  onFatal,
  log = console.log,
}) {
  const authDir = path.join(config.dataDir, 'auth')
  const logger = pino({ level: 'silent' })
  let sock = null
  let running = false
  let connecting = false
  let attempts = 0
  let reconnectTimer = null
  let pairingRequested = false

  function scheduleReconnect() {
    if (!running || reconnectTimer) return
    attempts += 1
    const delay = Math.min(30_000, 1500 * 2 ** Math.min(attempts, 4))
    log(`[whatsapp] reconnecting in ${Math.round(delay / 1000)}s`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect().catch((err) => log('[whatsapp] reconnect failed:', err.message))
    }, delay)
    if (typeof reconnectTimer.unref === 'function') reconnectTimer.unref()
  }

  async function connect() {
    if (!running || connecting) return
    connecting = true
    try {
      await fs.promises.mkdir(config.dataDir, { recursive: true })
      const { state, saveCreds } = await useMultiFileAuthState(authDir)

      let version
      try {
        version = (await fetchLatestBaileysVersion()).version
      } catch (_) {
        // Offline or blocked version lookup: Baileys falls back to its bundled version.
      }

      if (sock && sock.ev && typeof sock.ev.removeAllListeners === 'function') {
        sock.ev.removeAllListeners()
      }

      const socket = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        logger,
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
      })
      sock = socket

      socket.ev.on('creds.update', saveCreds)

      socket.ev.on('connection.update', (update) => {
        if (socket !== sock) return
        const { connection, lastDisconnect, qr } = update || {}

        if (qr) {
          attempts = 0
          if (config.whatsapp.pairingNumber) {
            if (!state.creds.registered && !pairingRequested) {
              pairingRequested = true
              socket.requestPairingCode(config.whatsapp.pairingNumber)
                .then((code) => {
                  if (onPairingCode) onPairingCode(code, config.whatsapp.pairingNumber)
                })
                .catch((err) => {
                  pairingRequested = false
                  log(`[whatsapp] pairing code failed: ${err.message}`)
                })
            }
          } else if (onQr) {
            onQr(qr)
          }
        }

        if (connection === 'open') {
          attempts = 0
          pairingRequested = false
          log(`[whatsapp] connected as ${(socket.user && socket.user.id) || 'unknown'}`)
          if (onOpen) onOpen(socket)
        }

        if (connection === 'close') {
          if (!running) return
          const error = lastDisconnect && lastDisconnect.error
          const statusCode = error && error.output && error.output.statusCode
          const reason = String((error && error.message) || '').slice(0, 160)
          if (FATAL_CODES.has(statusCode)) {
            running = false
            const messages = {
              [DisconnectReason.loggedOut]: 'This WhatsApp session was logged out. Delete data/auth and pair again.',
              [DisconnectReason.forbidden]: 'WhatsApp rejected this connection (403).',
              [DisconnectReason.connectionReplaced]: 'Another session replaced this connection. Only run one instance per WhatsApp number.',
              [DisconnectReason.badSession]: 'The saved session is invalid. Delete data/auth and pair again.',
              [DisconnectReason.multideviceMismatch]: 'Multi-device mismatch. Delete data/auth and pair again.',
            }
            log(`[whatsapp] ${messages[statusCode] || `fatal close (${statusCode})`}`)
            if (onFatal) onFatal(new Error(messages[statusCode] || `fatal close ${statusCode}`))
            return
          }
          log(`[whatsapp] connection closed (${statusCode || 'unknown'}${reason ? `: ${reason}` : ''})`)
          scheduleReconnect()
        }
      })

      socket.ev.on('messages.upsert', (upsert) => {
        if (!upsert || upsert.type !== 'notify') return
        for (const raw of upsert.messages || []) {
          if (!raw || !raw.message) continue
          Promise.resolve(onMessage(raw, socket)).catch((err) => {
            log('[whatsapp] message handler failed:', String((err && err.message) || err))
          })
        }
      })
    } catch (err) {
      log(`[whatsapp] connection failed: ${err.message}`)
      scheduleReconnect()
    } finally {
      connecting = false
    }
  }

  return {
    start() {
      if (running) return
      running = true
      connect().catch((err) => log(`[whatsapp] start failed: ${err.message}`))
    },
    async stop() {
      running = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      const socket = sock
      sock = null
      if (socket) {
        try {
          if (socket.ev && typeof socket.ev.removeAllListeners === 'function') socket.ev.removeAllListeners()
          await socket.end()
        } catch (_) {}
      }
    },
    getSocket() {
      return sock
    },
    isConnected() {
      return Boolean(sock && sock.user && sock.ws && sock.ws.isOpen)
    },
  }
}

module.exports = {
  createSocketManager,
  extractMessage,
  identitiesOf,
  botIds,
  isAddressedToBot,
  bareNumber,
  chunkText,
  sendText,
  downloadMedia,
  unwrapMessage,
  MAX_MEDIA_BYTES,
}
