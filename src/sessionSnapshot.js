'use strict'

/**
 * Session snapshots keep WhatsApp auth keys fresh on disk.
 *
 * A snapshot is only taken while the socket is connected, validated before it
 * replaces the archive, and validated again before it is restored. A logged-out
 * or half-written session is never saved over a working one.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const { promisify } = require('util')

const connectionState = require('./connectionState')

const execFileAsync = promisify(execFile)
const MIN_ARCHIVE_BYTES = 200

let settings = {
  dataDir: path.resolve(__dirname, '..', 'data'),
  authDirName: 'auth',
  archiveName: 'session.tgz',
  enabled: true,
  intervalMs: 15 * 60 * 1000,
  log: () => {},
  isPairing: () => false,
}

let snapshotTimer = null
let snapshotRunning = false
let lastHash = null
let lastAt = null
let lastError = null

function configure(next = {}) {
  settings = { ...settings, ...next }
  return settings
}

function authDirPath(dataDir = settings.dataDir) {
  return path.join(dataDir, settings.authDirName)
}

function archivePath(dataDir = settings.dataDir) {
  return path.join(dataDir, settings.archiveName)
}

function readCreds(authDir) {
  const file = path.join(authDir, 'creds.json')
  if (!fs.existsSync(file)) return { error: 'creds.json not found' }
  try {
    const creds = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { creds }
  } catch (err) {
    return { error: `creds.json unreadable: ${err.message}` }
  }
}

async function archiveAuthDir(rootDir, authDirName = settings.authDirName, archiveName = settings.archiveName) {
  const file = path.join(rootDir, archiveName)
  await execFileAsync('tar', ['-czf', file, '-C', rootDir, authDirName])
  const { stdout } = await execFileAsync('tar', ['-tzf', file])
  const listing = String(stdout)
  if (!listing.includes(`${authDirName}/creds.json`)) {
    throw new Error('the archive is missing creds.json')
  }
  if (listing.trim().split('\n').filter(Boolean).length < 5) {
    throw new Error('the archive looks empty')
  }
  return fs.readFileSync(file)
}

async function validateArchive(buffer, authDirName = settings.authDirName) {
  if (!buffer || buffer.length < MIN_ARCHIVE_BYTES) throw new Error('the archive is too small')
  if (buffer[0] !== 0x1f || buffer[1] !== 0x8b) throw new Error('not a gzip archive')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-archive-'))
  const file = path.join(dir, 'check.tgz')
  try {
    fs.writeFileSync(file, buffer)
    const { stdout } = await execFileAsync('tar', ['-tzf', file])
    const listing = String(stdout)
    if (!listing.includes(`${authDirName}/creds.json`)) {
      throw new Error('archive is missing creds.json')
    }
    if (listing.trim().split('\n').filter(Boolean).length < 5) {
      throw new Error('archive looks empty')
    }
    return listing
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {}
  }
}

function isConnected() {
  try {
    return connectionState.status().state === 'connected'
  } catch (_) {
    return false
  }
}

async function saveSnapshot(options = {}) {
  const force = Boolean(options.force)
  const dataDir = settings.dataDir
  if (!settings.enabled && !force) return { ok: false, skipped: 'disabled' }
  // Only save while connected: a closed or logged-out socket must never
  // overwrite the last working session archive.
  if (!isConnected()) return { ok: false, skipped: 'not connected' }
  if (settings.isPairing()) return { ok: false, skipped: 'pairing' }
  if (snapshotRunning) return { ok: false, skipped: 'busy' }

  const authDir = authDirPath(dataDir)
  const { creds, error } = readCreds(authDir)
  if (error) {
    lastError = error
    return { ok: false, error }
  }
  if (!creds.registered || !creds.me || !creds.me.id) {
    lastError = 'session is not registered'
    return { ok: false, error: lastError }
  }

  snapshotRunning = true
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-snapshot-'))
    try {
      fs.cpSync(authDir, path.join(tmp, settings.authDirName), { recursive: true })
      const buffer = await archiveAuthDir(tmp, settings.authDirName, settings.archiveName)
      const hash = crypto.createHash('sha256').update(buffer).digest('hex')
      if (!force && hash === lastHash) {
        lastAt = Date.now()
        return { ok: true, unchanged: true }
      }
      if (settings.isPairing()) return { ok: false, skipped: 'pairing' }
      const dest = archivePath(dataDir)
      const tmpDest = `${dest}.tmp`
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(tmpDest, buffer)
      fs.renameSync(tmpDest, dest)
      lastHash = hash
      lastAt = Date.now()
      lastError = null
      settings.log(`[session] saved ${settings.archiveName} snapshot (${Math.round(buffer.length / 1024)} KB)`)
      return { ok: true, bytes: buffer.length }
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (_) {}
    }
  } catch (err) {
    lastError = String((err && err.message) || err)
    return { ok: false, error: lastError }
  } finally {
    snapshotRunning = false
  }
}

function stop() {
  if (snapshotTimer) {
    clearTimeout(snapshotTimer)
    snapshotTimer = null
  }
}

function scheduleSnapshot(delayMs) {
  if (!settings.enabled || snapshotTimer || snapshotRunning) return
  if (!isConnected() || settings.isPairing()) return
  const now = Date.now()
  if (lastAt && now - lastAt < settings.intervalMs) return
  const delay = Math.max(0, Math.min(Number.isFinite(delayMs) ? Number(delayMs) : 20_000, settings.intervalMs))
  const timer = setTimeout(() => {
    snapshotTimer = null
    saveSnapshot().catch((err) => {
      lastError = String((err && err.message) || err)
      settings.log('[session] snapshot failed:', lastError)
    })
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
  snapshotTimer = timer
}

/**
 * Restore data/session.tgz into data/auth/ on startup when there is no live
 * session yet. Existing credentials always win; a corrupt archive is ignored.
 */
async function restoreSession(options = {}) {
  const dataDir = options.dataDir || settings.dataDir
  const authDirName = options.authDirName || settings.authDirName
  const archiveName = options.archiveName || settings.archiveName
  const authDir = path.join(dataDir, authDirName)
  if (fs.existsSync(path.join(authDir, 'creds.json'))) {
    return { ok: true, skipped: 'existing session' }
  }
  const file = path.join(dataDir, archiveName)
  if (!fs.existsSync(file)) return { ok: true, skipped: 'no snapshot' }
  let buffer
  try {
    buffer = fs.readFileSync(file)
    await validateArchive(buffer, authDirName)
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsapp-restore-'))
    try {
      const archive = path.join(stage, 'restore.tgz')
      fs.writeFileSync(archive, buffer)
      await execFileAsync('tar', ['-xzf', archive, '-C', stage])
      const restoredAuth = path.join(stage, authDirName)
      const { creds, error } = readCreds(restoredAuth)
      if (error) throw new Error(error)
      if (!creds.registered || !creds.me || !creds.me.id) throw new Error('snapshot session is not registered')
      fs.mkdirSync(dataDir, { recursive: true })
      fs.rmSync(authDir, { recursive: true, force: true })
      fs.cpSync(restoredAuth, authDir, { recursive: true })
    } finally {
      try { fs.rmSync(stage, { recursive: true, force: true }) } catch (_) {}
    }
    settings.log(`[session] restored ${archiveName} snapshot (${Math.round(buffer.length / 1024)} KB)`)
    return { ok: true, restored: true, bytes: buffer.length }
  } catch (err) {
    const message = String((err && err.message) || err)
    lastError = message
    settings.log(`[session] ignored invalid ${archiveName} snapshot: ${message}`)
    return { ok: false, error: message }
  }
}

function status() {
  return {
    enabled: settings.enabled,
    archive: settings.archiveName,
    lastAt,
    lastError,
    intervalMinutes: Math.max(1, Math.round(settings.intervalMs / 60000)),
    running: snapshotRunning,
  }
}

function reset() {
  stop()
  snapshotRunning = false
  lastHash = null
  lastAt = null
  lastError = null
}

module.exports = {
  configure,
  saveSnapshot,
  scheduleSnapshot,
  restoreSession,
  stop,
  status,
  archiveAuthDir,
  validateArchive,
  reset,
  _resetForTests: reset,
}
