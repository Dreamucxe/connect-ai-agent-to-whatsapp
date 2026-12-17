'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { downloadContentFromMessage } = require('@whiskeysockets/baileys')

const MAX_STICKER_BYTES = 4 * 1024 * 1024

const log = (...args) => console.log('[stickers]', ...args)

function parseTags(text) {
  const seen = new Set()
  const out = []
  for (const part of String(text || '').split(/[,\n;]+/)) {
    const tag = part
      .replace(/^[\s\-*•#\d.)]+/, '')
      .replace(/["'`]/g, '')
      .trim()
      .toLowerCase()
      .slice(0, 40)
    if (!tag || tag.length < 2 || seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
    if (out.length >= 8) break
  }
  return out
}

function contentText(data) {
  const content = data
    && data.choices
    && data.choices[0]
    && data.choices[0].message
    && data.choices[0].message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (part && (part.text || part.content)) || '').join(' ')
  }
  return ''
}

/**
 * A shared sticker library stored as WebP files plus an index with short tags.
 * Tags let the agent pick a relevant sticker; without them it picks randomly.
 */
class StickerLibrary {
  constructor({ dir, max = 300, tags = true, config, sharp = null, fetchImpl = fetch, log: logger = log }) {
    this.dir = dir
    this.max = max
    this.tagsEnabled = tags
    this.config = config || {}
    this.sharp = sharp
    this.fetchImpl = fetchImpl
    this.log = logger
    this.index = []
    this.lastSent = new Map()
    this.persistTimer = null
    this.ready = false
  }

  async load() {
    await fs.promises.mkdir(this.dir, { recursive: true })
    try {
      const raw = await fs.promises.readFile(path.join(this.dir, 'index.json'), 'utf8')
      const data = JSON.parse(raw)
      const entries = Array.isArray(data) ? data : (data && data.stickers) || []
      this.index = entries
        .filter((entry) => entry && typeof entry.id === 'string' && typeof entry.file === 'string')
        .map((entry) => ({
          id: entry.id,
          file: entry.file,
          bytes: Number(entry.bytes) || 0,
          addedAt: entry.addedAt || new Date(0).toISOString(),
          source: typeof entry.source === 'string' ? entry.source.slice(0, 20) : '',
          tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === 'string').slice(0, 8) : [],
        }))
      await this.prune()
      this.ready = true
      this.log(`library ready with ${this.index.length} sticker(s)`)
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`could not read index.json: ${err.message}`)
      this.ready = true
    }
    return this.index
  }

  count() {
    return this.index.length
  }

  list() {
    return this.index.slice()
  }

  async persist() {
    await fs.promises.mkdir(this.dir, { recursive: true })
    const file = path.join(this.dir, 'index.json')
    const tmp = `${file}.${process.pid}.tmp`
    await fs.promises.writeFile(tmp, JSON.stringify({ version: 1, stickers: this.index }, null, 2))
    await fs.promises.rename(tmp, file)
  }

  schedulePersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persist().catch((err) => this.log(`could not save index.json: ${err.message}`))
    }, 500)
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref()
  }

  async prune() {
    let removed = false
    while (this.index.length > this.max) {
      const entry = this.index.shift()
      removed = true
      try {
        await fs.promises.unlink(path.join(this.dir, entry.file))
      } catch (_) {}
    }
    if (removed) await this.persist()
  }

  /** Save a sticker buffer. Returns the index entry (or null when skipped). */
  async saveBuffer(buffer, { source = '' } = {}) {
    if (!buffer || buffer.length < 64 || buffer.length > MAX_STICKER_BYTES) return null
    const id = crypto.createHash('sha1').update(buffer).digest('hex').slice(0, 16)
    const existing = this.index.find((entry) => entry.id === id)
    if (existing) return existing

    const file = `${id}.webp`
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.writeFile(path.join(this.dir, file), buffer)
    const entry = {
      id,
      file,
      bytes: buffer.length,
      addedAt: new Date().toISOString(),
      source: String(source || '').slice(0, 20),
      tags: [],
    }
    this.index.push(entry)
    await this.prune()
    await this.persist()
    this.log(`saved sticker ${id} (${this.index.length}/${this.max})`)

    if (this.tagsEnabled) {
      this.tagSticker(buffer)
        .then(async (tags) => {
          if (!tags.length) return
          entry.tags = tags
          this.schedulePersist()
          this.log(`tagged ${id}: ${tags.join(', ')}`)
        })
        .catch((err) => this.log(`tagging ${id} skipped: ${err.message}`))
    }
    return entry
  }

  async saveIncoming(content, { source = '' } = {}) {
    if (!content) return null
    const stream = await downloadContentFromMessage(content, 'sticker')
    const chunks = []
    let total = 0
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > MAX_STICKER_BYTES) throw new Error('sticker is too large')
      chunks.push(buffer)
    }
    const buffer = Buffer.concat(chunks)
    return this.saveBuffer(buffer, { source })
  }

  /** Ask the vision model for short tags. Failures are harmless. */
  async tagSticker(buffer) {
    const provider = this.config.provider || {}
    if (!this.sharp || !provider.apiKey || !provider.visionModel) return []
    const png = await this.sharp(buffer, { animated: false }).png().toBuffer()
    const res = await this.fetchImpl(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${provider.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: provider.visionModel,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'List 3 to 6 short lowercase tags describing this sticker: objects, emotion, character, vibe. Reply with comma-separated tags only.',
            },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
          ],
        }],
        max_tokens: 40,
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`tagging API ${res.status}`)
    const data = await res.json()
    return parseTags(contentText(data))
  }

  pick(query = '') {
    if (!this.index.length) return null
    const tokens = String(query || '').toLowerCase().match(/[a-z0-9]+/g) || []
    let pool = this.index
    if (tokens.length) {
      const scored = this.index.map((entry) => {
        const hay = `${entry.tags.join(' ')} ${entry.source}`.toLowerCase()
        let score = 0
        for (const token of tokens) if (token.length > 1 && hay.includes(token)) score += 1
        return { entry, score }
      })
      const matches = scored.filter((item) => item.score > 0)
      if (matches.length) pool = matches.map((item) => item.entry)
    }
    return pool[Math.floor(Math.random() * pool.length)]
  }

  async send(sock, jid, query = '', quoted = null) {
    if (!this.index.length) return false
    let entry = this.pick(query)
    const last = this.lastSent.get(jid)
    if (entry && this.index.length > 1) {
      for (let i = 0; i < 3 && entry && entry.id === last; i++) entry = this.pick(query)
    }
    if (!entry) return false
    try {
      const buffer = await fs.promises.readFile(path.join(this.dir, entry.file))
      const options = quoted ? { quoted } : undefined
      await sock.sendMessage(jid, { sticker: buffer, mimetype: 'image/webp' }, options)
      this.lastSent.set(jid, entry.id)
      return true
    } catch (err) {
      this.log(`could not send ${entry.id}: ${err.message}`)
      return false
    }
  }

  async close() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    await this.persist().catch(() => {})
  }
}

module.exports = { StickerLibrary, parseTags }
