'use strict'

/**
 * Runtime pairing for remote deployments (Render, Railway, a VPS): request an
 * 8-character code from the Connect page, enter it on the phone, and the new
 * session replaces data/auth/ without a terminal or QR scan.
 *
 * When WhatsApp logs the device out, a fresh code for the saved number is
 * generated automatically (AUTO_PAIR=off disables that) and shown on the page.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const pino = require('pino')

const pairingLog = pino({ level: 'silent' })
const sessionSnapshot = require('./sessionSnapshot')

const PAIR_TIMEOUT_MS = 10 * 60 * 1000
const MAX_STARTS_PER_10_MIN = 3
const ACTIVE_STATUSES = ['starting', 'waiting', 'linked', 'saving']

let settings = {
  config: null,
  log: console.log,
  isShuttingDown: () => false,
  beforeReplace: async () => {},
  onLinked: () => {},
}

let job = null
const starts = []
let autoAttempted = false
let pendingLost = null

function configure(next = {}) {
  settings = { ...settings, ...next }
  return settings
}

function allowedNumbers() {
  const config = settings.config
  if (!config) return []
  if (config.connect && config.connect.numbers && config.connect.numbers.length) return config.connect.numbers
  return (config.access && config.access.owners) || []
}

function autoPairEnabled() {
  return Boolean(settings.config && settings.config.connect && settings.config.connect.autoPair)
}

function credsPhone() {
  const config = settings.config
  if (!config) return ''
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'auth', 'creds.json'), 'utf8'))
    const phone = String((creds.me && creds.me.id) || '').split(':')[0].split('@')[0].replace(/[^0-9]/g, '')
    if (phone.length >= 8 && phone.length <= 15) return phone
  } catch (_) {}
  return ''
}

/** The number to reconnect to automatically: last linked session, then config. */
function savedNumber() {
  const fromCreds = credsPhone()
  if (fromCreds) return fromCreds
  const config = settings.config
  if (!config) return ''
  if (config.whatsapp && config.whatsapp.pairingNumber) return config.whatsapp.pairingNumber
  return allowedNumbers()[0] || ''
}

function rateLimited() {
  const now = Date.now()
  while (starts.length && now - starts[0] > 10 * 60 * 1000) starts.shift()
  if (starts.length >= MAX_STARTS_PER_10_MIN) return true
  starts.push(now)
  return false
}

function setStatus(next, message) {
  if (!job) return
  job.status = next
  job.message = message || null
  job.updatedAt = Date.now()
  settings.log(`[pair] ${next}${message ? `: ${message}` : ''}`)
}

function statusPayload() {
  return {
    status: job ? job.status : 'idle',
    phone: job ? job.phone : null,
    code: job ? job.code : null,
    message: job ? job.message : null,
    auto: Boolean(job && job.auto),
    updatedAt: job ? job.updatedAt : null,
    startedAt: job ? job.startedAt : null,
    expiresAt: job ? job.expiresAt : null,
    active: Boolean(job && ACTIVE_STATUSES.includes(job.status)),
    preferredNumber: savedNumber(),
    allowedNumbers: allowedNumbers(),
    autoPair: autoPairEnabled(),
  }
}

function isActive() {
  return Boolean(job && ACTIVE_STATUSES.includes(job.status))
}

function endSocket(sock) {
  if (!sock) return
  try {
    if (sock.ev && typeof sock.ev.removeAllListeners === 'function') sock.ev.removeAllListeners()
  } catch (_) {}
  try {
    if (typeof sock.end === 'function') {
      const ended = sock.end(undefined)
      if (ended && typeof ended.catch === 'function') ended.catch(() => {})
    }
  } catch (_) {}
  try {
    const ws = sock.ws
    if (ws && ws.socket && typeof ws.socket.terminate === 'function' && !ws.isClosed) ws.socket.terminate()
  } catch (_) {}
}

function validatePhone(phoneRaw) {
  const phone = String(phoneRaw || '').replace(/[^0-9]/g, '')
  if (phone.length < 8 || phone.length > 15) {
    return { ok: false, error: 'Enter the full number with country code.' }
  }
  const allowed = allowedNumbers()
  if (allowed.length && !allowed.includes(phone)) {
    return { ok: false, error: 'That number is not allowed. Check PAIR_NUMBERS.' }
  }
  return { ok: true, phone }
}

function connectJob(jobRef) {
  if (!job || job !== jobRef || jobRef.finished) return
  if (jobRef.status === 'done' || jobRef.status === 'error') return

  const {
    makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    Browsers,
    DisconnectReason,
  } = require('@whiskeysockets/baileys')

  jobRef.attempts = (jobRef.attempts || 0) + 1

  ;(async () => {
    const authDir = path.join(jobRef.dir, 'auth')
    const { state, saveCreds } = await useMultiFileAuthState(authDir)
    let version
    try {
      version = (await fetchLatestBaileysVersion()).version
    } catch (_) {
      // Offline or blocked version lookup: Baileys falls back to its bundled version.
    }

    if (!job || job !== jobRef || jobRef.finished) return

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: pairingLog,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      qrTimeout: PAIR_TIMEOUT_MS,
      cachedGroupMetadata: async () => undefined,
      getMessage: async () => undefined,
    })
    jobRef.sock = sock
    sock.ev.on('creds.update', saveCreds)

    let requested = false
    sock.ev.on('connection.update', (update) => {
      if (!job || job !== jobRef || jobRef.finished) return
      const { connection, lastDisconnect, qr } = update || {}
      const err = lastDisconnect && lastDisconnect.error
      const code = err && err.output && err.output.statusCode

      if (qr && !state.creds.registered && !requested) {
        requested = true
        sock.requestPairingCode(jobRef.phone)
          .then((pairingCode) => {
            if (!job || job !== jobRef) return
            jobRef.code = pairingCode
            settings.log(`[pair] pairing code for ${jobRef.phone}: ${pairingCode}`)
            setStatus(
              'waiting',
              jobRef.auto
                ? `Code ready for ${jobRef.phone}. Enter it on WhatsApp.`
                : 'Enter this code on your phone.',
            )
          })
          .catch((e) => setStatus('error', `Could not create a code: ${e.message}`))
      }

      if (connection === 'open') {
        if (!job || job !== jobRef) {
          endSocket(sock)
          return
        }
        finish(jobRef).catch((e) => setStatus('error', e.message))
      }

      if (connection === 'close' && job === jobRef && jobRef.status !== 'done' && !jobRef.finished) {
        if (code === DisconnectReason.loggedOut) {
          setStatus('error', 'WhatsApp refused the link. Try again with a new code.')
          return
        }
        // 515 right after the code is requested is WhatsApp asking for a
        // restart; reconnect with the same auth so the link can complete.
        if (code === 515 && jobRef.attempts < 3 && !jobRef.finished) {
          setTimeout(() => connectJob(jobRef), 2000)
          return
        }
        if (jobRef.status === 'waiting' || jobRef.status === 'starting') {
          setStatus('error', `Connection closed (status ${code || '?'}). Try again.`)
        }
      }
    })
  })().catch((err) => {
    if (job === jobRef) setStatus('error', `Pairing failed: ${err.message}`)
  })
}

async function finish(jobRef) {
  if (!job || job !== jobRef || jobRef.finished) return
  jobRef.finished = true
  setStatus('saving', 'Device linked. Preparing the new session...')
  endSocket(jobRef.sock)
  jobRef.sock = null

  const config = settings.config
  const jobAuth = path.join(jobRef.dir, 'auth')
  const liveAuth = path.join(config.dataDir, 'auth')
  let buffer
  try {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const credsPath = path.join(jobAuth, 'creds.json')
    if (!fs.existsSync(credsPath)) throw new Error('creds.json was not written - the link did not complete')
    let creds
    try {
      creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
    } catch (err) {
      throw new Error(`creds.json is unreadable: ${err.message}`)
    }
    if (!creds.registered || !creds.me || !creds.me.id) {
      throw new Error('WhatsApp did not register the device - the link did not complete')
    }
    buffer = await sessionSnapshot.archiveAuthDir(jobRef.dir, 'auth', 'session.tgz')
    if (buffer.length < 200) throw new Error('the session archive is too small - refusing to save it')
  } catch (err) {
    setStatus('error', `Nothing was saved: ${err.message}`)
    try { fs.rmSync(jobRef.dir, { recursive: true, force: true }) } catch (_) {}
    drainPendingAutoPair()
    return
  }

  try {
    await settings.beforeReplace()
    fs.mkdirSync(config.dataDir, { recursive: true })
    const backup = path.join(config.dataDir, 'auth.previous')
    fs.rmSync(backup, { recursive: true, force: true })
    if (fs.existsSync(liveAuth)) fs.renameSync(liveAuth, backup)
    try {
      fs.cpSync(jobAuth, liveAuth, { recursive: true })
    } catch (err) {
      fs.rmSync(liveAuth, { recursive: true, force: true })
      if (fs.existsSync(backup)) fs.renameSync(backup, liveAuth)
      throw err
    }
    fs.rmSync(backup, { recursive: true, force: true })
    const archiveFile = path.join(config.dataDir, 'session.tgz')
    const tmpArchive = `${archiveFile}.tmp`
    fs.writeFileSync(tmpArchive, buffer)
    fs.renameSync(tmpArchive, archiveFile)
  } catch (err) {
    setStatus('error', `Could not replace the session: ${err.message}`)
    try { fs.rmSync(jobRef.dir, { recursive: true, force: true }) } catch (_) {}
    try { settings.onLinked() } catch (_) {}
    drainPendingAutoPair()
    return
  } finally {
    try { fs.rmSync(jobRef.dir, { recursive: true, force: true }) } catch (_) {}
  }

  setStatus('done', 'Device linked. Session saved and reconnecting...')
  try {
    settings.onLinked()
  } catch (err) {
    settings.log('[pair] reconnect after link failed:', String((err && err.message) || err))
  }
}

function resetJob() {
  if (!job) return
  job.finished = true
  if (job.timer) clearTimeout(job.timer)
  endSocket(job.sock)
  try { fs.rmSync(job.dir, { recursive: true, force: true }) } catch (_) {}
  job = null
}

async function startPairing(phoneRaw, options = {}) {
  const check = validatePhone(phoneRaw)
  if (!check.ok) return check
  if (job && ACTIVE_STATUSES.includes(job.status)) {
    return { ok: false, error: 'A pairing is already in progress. Wait for it to finish.' }
  }
  if (rateLimited()) return { ok: false, error: 'Too many attempts. Wait 10 minutes.' }

  resetJob()
  const config = settings.config
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-pair-'))
  fs.mkdirSync(path.join(dir, 'auth'), { recursive: true })

  const now = Date.now()
  job = {
    phone: check.phone,
    auto: Boolean(options.auto),
    dir,
    code: null,
    status: 'starting',
    message: options.auto
      ? `Auto-connecting ${check.phone}...`
      : 'Opening the WhatsApp connection for pairing...',
    updatedAt: now,
    startedAt: now,
    expiresAt: now + PAIR_TIMEOUT_MS,
    attempts: 0,
    finished: false,
    timer: null,
  }
  const jobRef = job
  jobRef.timer = setTimeout(() => {
    if (!job || job !== jobRef || jobRef.finished) return
    jobRef.finished = true
    endSocket(jobRef.sock)
    jobRef.sock = null
    setStatus('error', 'The code expired. Generate a new one.')
    try { fs.rmSync(jobRef.dir, { recursive: true, force: true }) } catch (_) {}
  }, PAIR_TIMEOUT_MS + 5000)
  if (typeof jobRef.timer.unref === 'function') jobRef.timer.unref()

  connectJob(jobRef)
  return { ok: true }
}

/**
 * Called when the live socket closes with a real logout (not a conflict).
 * Generates a fresh pairing code for the saved number and shows it on the
 * Connect page.
 */
async function handleConnectionLost(details = {}) {
  const statusCode = Number(details.statusCode) || 0
  const error = String(details.error || '')
  if (statusCode === 440 || /conflict/i.test(error)) return { ok: false, skipped: 'conflict' }
  if (statusCode !== 401) return { ok: false, skipped: 'not logged out' }
  if (!autoPairEnabled()) return { ok: false, skipped: 'disabled' }
  if (settings.isShuttingDown()) return { ok: false, skipped: 'shutting down' }
  if (autoAttempted) return { ok: false, skipped: 'already generated' }
  if (isActive()) {
    pendingLost = { statusCode, error }
    return { ok: false, skipped: 'pairing in progress' }
  }
  const phone = savedNumber()
  if (!phone) {
    settings.log('[pair] auto pairing skipped: no saved number')
    return { ok: false, error: 'No saved number for this connection.' }
  }
  const result = await startPairing(phone, { auto: true })
  if (result.ok) {
    autoAttempted = true
    settings.log(`[pair] auto pairing started for ${phone}`)
  } else {
    settings.log(`[pair] auto pairing not started: ${result.error}`)
  }
  return result
}

function drainPendingAutoPair() {
  if (pendingLost && !isActive()) {
    const details = pendingLost
    pendingLost = null
    handleConnectionLost(details).catch(() => {})
  }
}

function noteConnectionOpen() {
  autoAttempted = false
  pendingLost = null
}

function reset() {
  resetJob()
  starts.length = 0
  autoAttempted = false
  pendingLost = null
}

// After a finished or failed pairing, allow another logout to auto-pair.
function notePairingFinished() {
  if (!isActive()) drainPendingAutoPair()
}

module.exports = {
  configure,
  startPairing,
  handleConnectionLost,
  noteConnectionOpen,
  drainPendingAutoPair,
  notePairingFinished,
  reset,
  resetJob,
  statusPayload,
  isActive,
  savedNumber,
  allowedNumbers,
  validatePhone,
  _resetForTests: reset,
}
