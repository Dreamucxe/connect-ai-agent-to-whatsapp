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
  let connected = false
  let fatal = null
  let shuttingDown = false

  const server = http.createServer((req, res) => {
    const url = String(req.url || '').split('?')[0]
    if (url === '/' || url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (url === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        connected,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        chats: history.chatCount(),
        stickers: stickers ? stickers.count() : 0,
        stopped: Boolean(fatal),
      }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })

  if (config.port) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, '0.0.0.0', resolve)
    })
    log(`[web] health server on port ${config.port} (/health, /status)`)
  }

  const manager = createSocketManager({
    config,
    log,
    onMessage: (raw, sock) => agent.handle(raw, sock),
    onOpen: () => {
      connected = true
    },
    onQr: (qr) => {
      console.log('\nScan this QR code with WhatsApp -> Linked devices -> Link a device:\n')
      qrcode.generate(qr, { small: true })
    },
    onPairingCode: (code, number) => {
      console.log(`\nPairing code for +${number}: ${code}`)
      console.log('On the phone: WhatsApp -> Linked devices -> Link with phone number, then enter the code.\n')
    },
    onFatal: (err) => {
      fatal = err
      connected = false
      log(`[fatal] ${err.message}`)
      shutdown(1)
    },
  })

  async function shutdown(code = 0) {
    if (shuttingDown) return
    shuttingDown = true
    log('Shutting down...')
    try { await manager.stop() } catch (_) {}
    try { if (config.port) server.close() } catch (_) {}
    try { await history.close() } catch (err) { log(`[history] close failed: ${err.message}`) }
    try { if (stickers) await stickers.close() } catch (_) {}
    process.exit(code)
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
