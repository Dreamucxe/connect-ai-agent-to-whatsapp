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

const connectionState = require('./connectionState')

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

/**
 * Split a reply into several short texts for a natural texting rhythm.
 * Paragraphs and sentences stay together when they fit; fenced code blocks
 * stay in one piece unless they are longer than maxChars.
 */
function splitReply(text, maxChars = 400) {
  const value = String(text || '').trim()
  if (!value) return []
  const limit = Math.floor(Number(maxChars))
  if (!Number.isFinite(limit) || limit <= 0 || value.length <= limit) return [value]

  const fences = []
  const masked = value.replace(/```[\s\S]*?```/g, (block) => {
    fences.push(block)
    return `\u0000FENCE${fences.length - 1}\u0000`
  })

  const pieces = []
  const pushText = (block) => {
    const trimmed = String(block || '').trim()
    if (!trimmed) return
    if (trimmed.length <= limit) {
      pieces.push(trimmed)
      return
    }
    for (const part of chunkText(trimmed, limit)) pieces.push(part)
  }

  for (const paragraph of masked.split(/\n{2,}/)) {
    if (paragraph.trim().length <= limit) {
      pushText(paragraph)
      continue
    }
    const sentences = paragraph
      .split(/(?<=[.!?])\s+|\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
    let current = ''
    for (const sentence of sentences) {
      const next = current ? `${current} ${sentence}` : sentence
      if (next.length <= limit) {
        current = next
        continue
      }
      if (current) pushText(current)
      current = ''
      if (sentence.length <= limit) current = sentence
      else pushText(sentence)
    }
    if (current) pushText(current)
  }

  const out = []
  for (const piece of pieces) {
    const restored = piece.replace(/\u0000FENCE(\d+)\u0000/g, (_, index) => fences[Number(index)] || '')
    if (restored.length <= limit) out.push(restored)
    else for (const part of chunkText(restored, limit)) out.push(part)
  }
  return out.filter(Boolean)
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
  DisconnectReason.badSession,
  DisconnectReason.multideviceMismatch,
])

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => clearTimeout(timer))
}

/**
 * Owns the Baileys socket, authentication, QR/pairing output and reconnects.
 * Only one socket exists per process: superseded sockets are detached, ended
 * and terminated so WhatsApp does not report a "conflict" between two copies.
 */
function createSocketManager({
  config,
  onMessage,
  onOpen,
  onQr,
  onPairingCode,
  onFatal,
  onLoggedOut,
  onClose,
  isPairing = () => false,
  log = console.log,
}) {
  const authDir = path.join(config.dataDir, 'auth')
  const logger = pino({ level: 'silent' })
  let sock = null
  let running = false
  let stopped = false
  let connecting = false
  let attempts = 0
  let reconnectTimer = null
  let watchdogTimer = null
  let pairingRequested = false
  let lastCloseAt = 0
  let lastCloseCode = 0
  let lastCloseConflict = false
  const supersededSockets = new WeakSet()

  function isStale(socket) {
    if (socket !== sock) return true
    return supersededSockets.has(socket)
  }

  async function closeSocket(socket, reason) {
    if (!socket) return
    try { supersededSockets.add(socket) } catch (_) {}
    try {
      if (socket.ev && typeof socket.ev.removeAllListeners === 'function') {
        socket.ev.removeAllListeners()
      }
    } catch (_) {}
    try {
      if (typeof socket.end === 'function') {
        await withTimeout(socket.end(new Error(reason)), 1500)
      }
    } catch (_) {}
    try {
      const ws = socket.ws
      if (ws && ws.socket && typeof ws.socket.terminate === 'function' && !ws.isClosed) {
        ws.socket.terminate()
      } else if (ws && typeof ws.close === 'function' && !ws.isClosed) {
        const closed = ws.close()
        if (closed && typeof closed.catch === 'function') closed.catch(() => {})
      }
    } catch (_) {}
  }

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
    if (isPairing()) {
      scheduleReconnect()
      return
    }
    connecting = true
    try {
      await fs.promises.mkdir(config.dataDir, { recursive: true })
      if (sock) {
        const previous = sock
        sock = null
        await closeSocket(previous, 'replacing socket')
      }
      const { state, saveCreds } = await useMultiFileAuthState(authDir)
      let version
      try {
        version = (await fetchLatestBaileysVersion()).version
      } catch (_) {
        // Offline or blocked version lookup: Baileys falls back to its bundled version.
      }
      if (!running) return
      if (isPairing()) {
        scheduleReconnect()
        return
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
      connectionState.markConnecting((state.creds.me && state.creds.me.id) || null)

      socket.ev.on('creds.update', saveCreds)

      socket.ev.on('connection.update', (update) => {
        if (isStale(socket)) return
        const { connection, lastDisconnect, qr } = update || {}

        if (connection === 'connecting') {
          connectionState.markConnecting((socket.user && socket.user.id) || null)
        }

        if (qr) {
          attempts = 0
          if (isPairing()) return
          if (config.whatsapp.pairingNumber) {
            if (!state.creds.registered && !pairingRequested) {
              pairingRequested = true
              socket.requestPairingCode(config.whatsapp.pairingNumber)
                .then((code) => {
                  if (isStale(socket)) return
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
          connectionState.markOpen((socket.user && socket.user.id) || (state.creds.me && state.creds.me.id) || null)
          log(`[whatsapp] connected as ${(socket.user && socket.user.id) || 'unknown'}`)
          if (onOpen) onOpen(socket)
        }

        if (connection === 'close') {
          if (!running) return
          const error = lastDisconnect && lastDisconnect.error
          let statusCode = Number(error && error.output && error.output.statusCode) || 0
          const reason = String((error && error.message) || '').slice(0, 160)
          const conflict = statusCode === 440 || /conflict/i.test(reason)
          // WhatsApp sometimes wraps a conflict stream error in 401. Treat it
          // as the retryable 440 instead of a real logout.
          if (conflict && statusCode === 401) statusCode = 440
          const errorText = conflict
            ? `Stream Errored (conflict)${reason && !/conflict/i.test(reason) ? `: ${reason}` : ''}`
            : reason
          connectionState.markClose({ statusCode, error: errorText })
          lastCloseAt = Date.now()
          lastCloseCode = statusCode
          lastCloseConflict = conflict

          if (conflict) {
            log(`[whatsapp] connection conflict (${statusCode}); reconnecting`)
            pairingRequested = false
            if (onClose) onClose({ statusCode, error: errorText, conflict: true })
            scheduleReconnect()
            return
          }

          if (FATAL_CODES.has(statusCode)) {
            pairingRequested = false
            if (statusCode === DisconnectReason.loggedOut) {
              running = false
              log('[whatsapp] this WhatsApp session was logged out. Pair again from the Connect page or with PAIRING_NUMBER.')
              if (onClose) onClose({ statusCode, error: errorText, conflict: false })
              if (onLoggedOut) onLoggedOut({ statusCode, error: errorText })
              return
            }
            running = false
            const messages = {
              [DisconnectReason.forbidden]: 'WhatsApp rejected this connection (403).',
              [DisconnectReason.badSession]: 'The saved session is invalid. Delete data/auth and pair again.',
              [DisconnectReason.multideviceMismatch]: 'Multi-device mismatch. Delete data/auth and pair again.',
            }
            log(`[whatsapp] ${messages[statusCode] || `fatal close (${statusCode})`}`)
            if (onClose) onClose({ statusCode, error: errorText, conflict: false })
            if (onFatal) onFatal(new Error(messages[statusCode] || `fatal close ${statusCode}`))
            return
          }

          log(`[whatsapp] connection closed (${statusCode || 'unknown'}${reason ? `: ${reason}` : ''})`)
          if (onClose) onClose({ statusCode, error: errorText, conflict: false })
          scheduleReconnect()
        }
      })

      socket.ev.on('messages.upsert', (upsert) => {
        if (isStale(socket)) return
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

  function startWatchdog() {
    if (watchdogTimer) return
    if (config.watchdog && config.watchdog.enabled === false) return
    const downMs = Math.max(15_000, Number(config.watchdog && config.watchdog.downMs) || 120_000)
    const conflictMs = Math.max(5_000, Number(config.watchdog && config.watchdog.conflictMs) || 15_000)
    watchdogTimer = setInterval(() => {
      if (!running || connecting || isPairing()) return
      const st = connectionState.status()
      const ws = sock && sock.ws
      const open = Boolean(ws && ws.isOpen === true && ws.isClosed !== true)
      if (open) return
      if (lastCloseCode === 401 && !lastCloseConflict) return
      if (st.loggedOut && !lastCloseConflict) return
      const since = lastCloseAt || st.downSince || 0
      if (!since) return
      const downElapsed = Date.now() - since
      const limit = lastCloseConflict ? conflictMs : downMs
      if (downElapsed < limit) return
      log(`[whatsapp] socket down ${Math.round(downElapsed / 1000)}s; forcing a fresh connection`)
      reconnect('watchdog')
    }, 15_000)
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref()
  }

  async function waitWhileConnecting(maxMs = 3000) {
    const start = Date.now()
    while (connecting && Date.now() - start < maxMs) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  async function replaceSocket(reason) {
    await waitWhileConnecting()
    const current = sock
    sock = null
    if (current) await closeSocket(current, `whatsapp ${reason}`)
    if (!running) return
    if (isPairing()) {
      scheduleReconnect()
      return
    }
    attempts = 0
    pairingRequested = false
    connectionState.markConnecting()
    connect().catch((err) => log('[whatsapp] reconnect failed:', err.message))
  }

  /**
   * Close the current socket and open a fresh one. Logged-out sessions cannot
   * reconnect without a new pair, so they are rejected instead.
   */
  function reconnect(reason = 'manual reconnect') {
    if (isPairing()) {
      return { ok: false, error: 'A pairing is in progress. Finish linking the device first.' }
    }
    const st = connectionState.status()
    if (st.loggedOut) {
      return { ok: false, error: 'This session is logged out. Generate a new pairing code on the Connect page.' }
    }
    if (stopped) {
      return { ok: false, error: 'The WhatsApp connection is stopped.' }
    }
    if (!running) {
      // Allow a manual reconnect after a fatal close; pairing finish uses start().
      running = true
      startWatchdog()
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    log(`[whatsapp] ${reason}: replacing socket`)
    replaceSocket(reason).catch((err) => log(`[whatsapp] ${reason} failed: ${err.message}`))
    return { ok: true, message: 'Closing the current socket so the bot reconnects.' }
  }

  return {
    start() {
      stopped = false
      if (running) return
      running = true
      attempts = 0
      pairingRequested = false
      startWatchdog()
      connect().catch((err) => log(`[whatsapp] start failed: ${err.message}`))
    },
    async stop() {
      stopped = true
      running = false
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      if (watchdogTimer) {
        clearInterval(watchdogTimer)
        watchdogTimer = null
      }
      const current = sock
      sock = null
      if (current) await closeSocket(current, 'whatsapp shutdown')
    },
    reconnect,
    getSocket() {
      return sock
    },
    getStatus(now = Date.now()) {
      const st = connectionState.status(now)
      const ws = sock && sock.ws
      const liveOpen = Boolean(ws && ws.isOpen === true && ws.isClosed !== true)
      const next = { ...st, lastClose: st.lastClose ? { ...st.lastClose } : null }
      if (liveOpen) {
        return {
          ...next,
          open: true,
          connecting: false,
          closed: false,
          loggedOut: false,
          state: 'connected',
          downSince: null,
          downSeconds: 0,
          user: (sock.user && sock.user.id) || next.user,
        }
      }
      if (next.open && !liveOpen) {
        next.open = false
        next.closed = true
        next.state = next.loggedOut ? 'logged_out' : 'disconnected'
        if (!next.downSince) next.downSince = now
        next.downSeconds = next.downSince
          ? Math.max(0, Math.round((now - next.downSince) / 1000))
          : 0
      }
      return next
    },
    isConnected() {
      const ws = sock && sock.ws
      return Boolean(ws && ws.isOpen === true && ws.isClosed !== true && sock.user)
    },
  }
}

module.exports = {
  splitReply,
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
