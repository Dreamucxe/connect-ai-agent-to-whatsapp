'use strict'

require('dotenv').config()

const http = require('http')
const path = require('path')
const qrcode = require('qrcode-terminal')

const { buildConfig, validateConfig, summaryLines } = require('./config')
const { HistoryStore } = require('./memory')
const { StickerLibrary } = require('./stickers')
const { Agent } = require('./agent')
const { createSocketManager } = require('./whatsapp')
const sessionSnapshot = require('./sessionSnapshot')
const pairing = require('./pairing')
const { createConnectPage } = require('./connectPage')

const log = (...args) => console.log(...args)

async function main() {
  const config = buildConfig()
  const errors = validateConfig(config)
  if (errors.length) {
    console.error('Configuration error:')
    for (const error of errors) console.error(`  - ${error}`)
    console.error('\nCopy .env.example to .env and fill in the values. See docs/SETUP.md.')
    process.exitCode = 1
    return
  }

  log('Starting WhatsApp AI agent')
  for (const line of summaryLines(config)) log(`  ${line}`)

  sessionSnapshot.configure({
    dataDir: config.dataDir,
    authDirName: 'auth',
    archiveName: 'session.tgz',
    enabled: config.snapshots.enabled,
    intervalMs: config.snapshots.intervalMs,
    log,
    isPairing: () => pairing.isActive(),
  })
  const restored = await sessionSnapshot.restoreSession()
  if (restored.restored) log('[session] session restored from snapshot')
  else if (restored.error) log(`[session] snapshot ignored: ${restored.error}`)

  const history = new HistoryStore({
    file: path.join(config.dataDir, 'history.json'),
    limit: config.history.limit,
    log,
  })
  await history.load()

  let stickers = null
  if (config.stickers.enabled) {
    let sharp = null
    try {
      sharp = require('sharp')
    } catch (err) {
      log(`[stickers] sharp unavailable, sticker tagging disabled: ${err.message}`)
    }
    stickers = new StickerLibrary({
      dir: path.join(config.dataDir, 'stickers'),
      max: config.stickers.max,
      tags: config.stickers.tags,
      config,
      sharp,
      log,
    })
    await stickers.load()
  }

  const agent = new Agent({ config, history, stickers, log })

  const startedAt = Date.now()
  let fatal = null
  let shuttingDown = false

  // These callbacks run after startup, once `server` and `shutdown` exist.
  const manager = createSocketManager({
    config,
    log,
    isPairing: () => pairing.isActive(),
    onMessage: (raw, sock) => agent.handle(raw, sock),
    onOpen: () => {
      pairing.noteConnectionOpen()
      sessionSnapshot.scheduleSnapshot()
    },
    onClose: () => {},
    onLoggedOut: (details) => {
      Promise.resolve(pairing.handleConnectionLost(details)).catch((err) => {
        log('[pair] auto pairing failed:', String((err && err.message) || err))
      })
    },
    onQr: (qr) => {
      console.log('\nScan this QR code with WhatsApp -> Linked devices -> Link a device:\n')
      qrcode.generate(qr, { small: true })
    },
    onPairingCode: (code, number) => {
      console.log(`\nPairing code for +${number}: ${code}`)
      console.log('On the phone: WhatsApp -> Linked devices -> Link with phone number, then enter the code. Or set CONNECT_PIN and use /connect.\n')
    },
    onFatal: (err) => {
      fatal = err
      log(`[fatal] ${err.message}`)
      shutdown(1)
    },
  })

  pairing.configure({
    config,
    log,
    isShuttingDown: () => shuttingDown,
    beforeReplace: () => manager.stop(),
    onLinked: () => manager.start(),
  })

  const connectPage = config.connect.pin
    ? createConnectPage({ config, manager, pairing, snapshot: sessionSnapshot, log })
    : null

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log('[web] request failed:', String((err && err.message) || err))
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'internal error' }))
      } else {
        res.end()
      }
    })
  })

  async function handleRequest(req, res) {
    const url = String(req.url || '/').split('?')[0]
    if ((url === '/connect' || url.startsWith('/connect/')) && connectPage) {
      const handled = await connectPage.handle(req, res)
      if (handled !== false) return
    }
    if (url === '/' || url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url === '/status') {
      const conn = manager.getStatus()
      const pair = pairing.statusPayload()
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify({
        connected: conn.state === 'connected',
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        chats: history.chatCount(),
        stickers: stickers ? stickers.count() : 0,
        stopped: Boolean(fatal),
        connection: {
          state: conn.state,
          open: conn.open,
          connecting: conn.connecting,
          loggedOut: conn.loggedOut,
          conflictCount: conn.conflictCount,
          lastConflictAt: conn.lastConflictAt,
          connectedAt: conn.connectedAt,
          downSince: conn.downSince,
          downSeconds: conn.downSeconds,
          lastClose: conn.lastClose,
        },
        pairing: {
          status: pair.status,
          active: pair.active,
          autoPair: pair.autoPair,
        },
        snapshot: sessionSnapshot.status(),
      }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  }

  if (config.port) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, '0.0.0.0', resolve)
    })
    log(`[web] health server on port ${config.port} (/health, /status${connectPage ? ', /connect' : ''})`)
  } else if (connectPage) {
    log('[web] PORT=0 disables the Connect page as well')
  }

  function shutdown(code = 0) {
    if (shuttingDown) return
    shuttingDown = true
    log('Shutting down...')
    const finish = async () => {
      try {
        if (config.snapshots.enabled && manager.getStatus().state === 'connected') {
          await sessionSnapshot.saveSnapshot({ force: true })
        }
      } catch (err) {
        log(`[session] shutdown snapshot failed: ${err.message}`)
      }
      sessionSnapshot.stop()
      try { agent.stop() } catch (_) {}
      try { pairing.reset() } catch (_) {}
      try { await manager.stop() } catch (_) {}
      try { if (config.port) server.close() } catch (_) {}
      try { await history.close() } catch (err) { log(`[history] close failed: ${err.message}`) }
      try { if (stickers) await stickers.close() } catch (_) {}
      process.exit(code)
    }
    finish().catch((err) => {
      log('[shutdown]', String((err && err.message) || err))
      process.exit(code)
    })
  }

  process.on('SIGINT', () => { shutdown(0) })
  process.on('SIGTERM', () => { shutdown(0) })
  process.on('unhandledRejection', (err) => {
    log('[unhandledRejection]', (err && err.stack) || err)
  })
  process.on('uncaughtException', (err) => {
    log('[uncaughtException]', (err && err.stack) || err)
  })

  manager.start()
}

main().catch((err) => {
  console.error('Startup failed:', (err && err.stack) || err)
  process.exit(1)
})
