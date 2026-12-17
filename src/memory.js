'use strict'

/**
 * Per-chat conversation history, saved to a small JSON file so replies keep
 * context across restarts. No database is required.
 */

const fs = require('fs')
const path = require('path')

const MAX_ENTRY_CHARS = 4000

class HistoryStore {
  constructor({ file, limit = 20, log = console.log }) {
    this.file = file
    this.limit = limit
    this.log = log
    this.chats = new Map()
    this.dirty = false
    this.timer = null
    this.saving = null
  }

  async load() {
    try {
      const raw = await fs.promises.readFile(this.file, 'utf8')
      const data = JSON.parse(raw)
      const chats = data && typeof data.chats === 'object' ? data.chats : {}
      for (const [chat, entries] of Object.entries(chats)) {
        if (!Array.isArray(entries)) continue
        const clean = entries
          .filter((entry) => entry
            && (entry.role === 'user' || entry.role === 'assistant')
            && typeof entry.content === 'string')
          .map((entry) => ({
            role: entry.role,
            content: entry.content.slice(0, MAX_ENTRY_CHARS),
            at: Number(entry.at) || 0,
          }))
          .slice(-this.limit)
        if (clean.length) this.chats.set(chat, clean)
      }
      this.log(`[history] loaded ${this.chats.size} chat(s)`)
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`[history] could not read ${path.basename(this.file)}: ${err.message}`)
    }
  }

  get(chat) {
    return (this.chats.get(chat) || []).map((entry) => ({ role: entry.role, content: entry.content }))
  }

  append(chat, role, content) {
    if (!chat || (role !== 'user' && role !== 'assistant')) return
    if (typeof content !== 'string' || !content.trim()) return
    const list = this.chats.get(chat) || []
    list.push({ role, content: content.slice(0, MAX_ENTRY_CHARS), at: Date.now() })
    while (list.length > this.limit) list.shift()
    this.chats.set(chat, list)
    this.scheduleSave()
  }

  reset(chat) {
    if (chat) this.chats.delete(chat)
    this.scheduleSave()
  }

  clear() {
    this.chats.clear()
    this.scheduleSave()
  }

  chatCount() {
    return this.chats.size
  }

  scheduleSave() {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush().catch((err) => this.log(`[history] save failed: ${err.message}`))
    }, 300)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  async flush() {
    if (this.saving) {
      await this.saving
      if (!this.dirty) return
    }
    if (!this.dirty) return
    this.dirty = false
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      chats: Object.fromEntries(this.chats),
    }
    const task = (async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      await fs.promises.writeFile(tmp, JSON.stringify(payload, null, 2))
      await fs.promises.rename(tmp, this.file)
    })()
    this.saving = task
    try {
      await task
    } catch (err) {
      this.dirty = true
      throw err
    } finally {
      if (this.saving === task) this.saving = null
    }
  }

  async close() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    await this.flush()
  }
}

module.exports = { HistoryStore, MAX_ENTRY_CHARS }
