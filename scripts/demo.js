#!/usr/bin/env node
'use strict'

/**
 * Offline demo: runs the real agent code against a local fake
 * OpenAI-compatible server. No WhatsApp connection and no API key needed.
 *
 *   node scripts/demo.js
 */

const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { buildConfig } = require('../src/config')
const { Agent } = require('../src/agent')
const { HistoryStore } = require('../src/memory')

function startFakeProvider() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const messages = Array.isArray(body.messages) ? body.messages : []
      const last = messages[messages.length - 1] || {}
      const text = typeof last.content === 'string'
        ? last.content
        : Array.isArray(last.content)
          ? last.content.map((part) => (part && part.text) || '').join(' ')
          : ''
      const reply = /sticker/i.test(text)
        ? '[sticker: happy cat]'
        : `Demo reply: you said "${String(text).slice(0, 60)}"`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

async function main() {
  const server = await startFakeProvider()
  const port = server.address().port
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wa-agent-demo-'))

  const config = buildConfig({
    OWNER_NUMBER: '2348000000001',
    AI_BASE_URL: `http://127.0.0.1:${port}/v1`,
    AI_MODEL: 'demo-model',
    AI_VOICE: 'off',
    DATA_DIR: dataDir,
    PORT: '0',
  })

  const history = new HistoryStore({ file: path.join(dataDir, 'history.json'), limit: 10 })
  await history.load()

  const stickers = {
    count: () => 1,
    async send(sock, jid, query) {
      console.log(`  -> sticker to ${jid} (query: ${query || 'any'})`)
      return true
    },
  }

  const agent = new Agent({ config, history, stickers, log: () => {} })
  const sock = {
    user: { id: '2348000000001:1@s.whatsapp.net' },
    async sendMessage(jid, content) {
      console.log(`  -> text to ${jid}: ${String(content.text || '').split('\n')[0]}`)
      return { key: { id: `demo-${Date.now()}` } }
    },
    async sendPresenceUpdate() {},
  }

  const chat = '2348000000001@s.whatsapp.net'
  let counter = 0
  const message = (text) => ({
    key: { remoteJid: chat, fromMe: false, id: `demo-${++counter}` },
    message: { conversation: text },
    pushName: 'Owner',
  })

  console.log('1) Normal message')
  await agent.handle(message('Hello there!'), sock)

  console.log('\n2) Local command (no model call)')
  await agent.handle(message('.help'), sock)

  console.log('\n3) Sticker request')
  await agent.handle(message('Send me a sticker please'), sock)

  console.log('\n4) History saved for this chat:')
  for (const entry of history.get(chat)) {
    console.log(`  ${entry.role}: ${entry.content.split('\n')[0]}`)
  }

  await history.close()
  await new Promise((resolve) => server.close(resolve))
  await fs.promises.rm(dataDir, { recursive: true, force: true })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
