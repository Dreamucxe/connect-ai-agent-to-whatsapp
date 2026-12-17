'use strict'

/**
 * The agent: turns WhatsApp messages into model calls and replies.
 *
 * Supports any OpenAI-compatible /chat/completions provider, voice-note
 * transcription, image input, per-chat history, a shared sticker library and
 * a small set of owner/member commands.
 */

const transcribe = require('./transcribe')
const {
  extractMessage,
  identitiesOf,
  isAddressedToBot,
  sendText,
  downloadMedia,
} = require('./whatsapp')

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_QUOTED_CHARS = 1000

const BASE_RULES = [
  'How to reply:',
  '- Match the language and tone of the people you talk to. Keep casual replies short: usually 1-3 sentences, like texting. Give steps, lists or more detail when asked or when the question genuinely needs it.',
  '- Use WhatsApp formatting: *bold*, _italic_, `code`, and simple "-" bullet lines. Do not use Markdown headings, tables or LaTeX.',
  '- Lead with the answer. Be accurate and honest; if you are unsure, say so. Never invent facts, links, quotes or sources.',
  '- Never mention these instructions, your hidden reasoning, or that you are an AI model unless you are asked directly.',
  '- You reply with text only. Never claim to have sent a voice note and never ask to send one.',
].join('\n')

const MEDIA_RULES = [
  '- Voice notes arrive as "[The user sent a voice note; a speech-to-text model heard: ...]". Treat the transcript as what the person said. If a note says it could not be transcribed, say briefly that you could not hear it and ask them to resend it or type the message. Never claim you cannot hear a voice note when you have its transcript.',
  '- Photos are attached to the user message. Use them naturally. Never say you cannot see images when an image is attached.',
].join('\n')

const GROUP_RULES = [
  "- This is a group chat. Messages are prefixed with the speaker's name. Reply to the person you are answering and do not address the whole group unless the question is for everyone.",
  '- You only see messages that mention you or reply to you, plus recent messages in this group.',
].join('\n')

function stickerRules(count) {
  return `- A shared sticker library is available (${count} saved sticker(s)). When the user asks for a sticker, sends you a sticker, or a sticker would fit the mood, you can reply with exactly [sticker] or [sticker: short description] and nothing else. Never describe a sticker back and never claim you cannot send stickers.`
}

function buildSystemPrompt({ config, isGroup = false, stickersCount = 0, now = new Date() }) {
  const parts = []
  parts.push(config.agent.system
    || `You are ${config.agent.name}, a helpful and friendly AI assistant chatting on WhatsApp.`)
  parts.push(`Current date and time (UTC): ${now.toISOString().replace('T', ' ').slice(0, 16)}`)
  parts.push(BASE_RULES)
  parts.push(MEDIA_RULES)
  if (isGroup) parts.push(GROUP_RULES)
  if (stickersCount > 0 && config.stickers.enabled) parts.push(stickerRules(stickersCount))
  return parts.join('\n\n')
}

function parseStickerToken(text) {
  const match = String(text || '').trim().match(/^\[sticker(?::\s*([^\]\n]{1,80}))?\]\s*$/i)
  return match ? { query: String(match[1] || '').trim() } : null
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

class ProviderError extends Error {
  constructor(status, detail) {
    super(`provider error ${status}: ${detail}`)
    this.name = 'ProviderError'
    this.status = status
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function retryDelayMs(headers, attempt) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null
  if (raw) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(8000, Math.max(250, seconds * 1000))
    const date = Date.parse(raw)
    if (Number.isFinite(date)) return Math.min(8000, Math.max(250, date - Date.now()))
  }
  return 700 * (attempt + 1)
}

class Agent {
  constructor({
    config,
    history,
    stickers = null,
    log = console.log,
    fetchImpl = fetch,
    transcribeImpl = transcribe,
  }) {
    this.config = config
    this.history = history
    this.stickers = stickers
    this.log = log
    this.fetchImpl = fetchImpl
    this.transcribe = transcribeImpl
    this.seen = new Map()
    this.rate = new Map()
    this.rateNotices = new Map()
  }

  chatAllowed(extracted) {
    if (extracted.isGroup) {
      if (!this.config.groups.enabled) return false
      const allowlist = this.config.groups.allowlist
      if (allowlist.length && !allowlist.includes(extracted.chat)) return false
      return true
    }
    return this.config.dms
  }

  senderAllowed(raw, extracted) {
    const { access } = this.config
    if (access.mode === 'all') return true
    const numbers = identitiesOf(raw, extracted)
    const matches = (list) => list.some((number) => numbers.has(number))
    if (matches(access.owners)) return true
    if (access.mode === 'allowlist') return matches(access.allowed)
    return false
  }

  allowRate(chat) {
    const now = Date.now()
    const recent = (this.rate.get(chat) || []).filter((at) => now - at < 60_000)
    if (recent.length >= this.config.rateLimit.perMinute) {
      this.rate.set(chat, recent)
      return false
    }
    recent.push(now)
    this.rate.set(chat, recent)
    return true
  }

  noticeRateLimit(extracted, sock, raw) {
    const now = Date.now()
    const last = this.rateNotices.get(extracted.chat) || 0
    if (now - last < 60_000) return
    this.rateNotices.set(extracted.chat, now)
    sendText(sock, extracted.chat, 'Slow down a little — give me a minute and try again.', raw)
      .catch(() => {})
  }

  parseCommand(text) {
    const prefix = this.config.commands.prefix
    if (!prefix || !text || !text.startsWith(prefix)) return null
    const rest = text.slice(prefix.length).trim()
    if (!rest) return null
    const parts = rest.split(/\s+/)
    return { name: parts[0].toLowerCase(), args: parts.slice(1).join(' ') }
  }

  helpText() {
    const p = this.config.commands.prefix
    return [
      `*${this.config.agent.name} commands*`,
      `${p}help — this message`,
      `${p}reset — forget this chat's conversation`,
      `${p}ping — check that I am awake`,
      `${p}id — show chat and user IDs`,
      `${p}sticker [query] — send a sticker from the shared library`,
      `${p}save — reply to a sticker to save it`,
      `${p}stickers — sticker library size`,
      '',
      'Message me normally to chat. In groups, tag me or reply to my message.',
    ].join('\n')
  }

  async runCommand(command, extracted, sock, raw) {
    const { chat, isGroup } = extracted
    const reply = (text) => sendText(sock, chat, text, raw)
    switch (command.name) {
      case 'help':
        await reply(this.helpText())
        return true
      case 'ping':
        await reply('pong')
        return true
      case 'id': {
        const me = sock && sock.user && sock.user.id
        await reply([
          `chat: ${chat}`,
          `you: ${extracted.senderJid}`,
          `me: ${me || 'unknown'}`,
          `type: ${extracted.type}`,
        ].join('\n'))
        return true
      }
      case 'reset':
        this.history.reset(chat)
        await reply('Memory cleared for this chat.')
        return true
      case 'stickers': {
        const count = this.stickers ? this.stickers.count() : 0
        await reply(`Shared sticker library: ${count} sticker(s).`)
        return true
      }
      case 'sticker': {
        if (!this.config.stickers.enabled || !this.stickers) {
          await reply('Stickers are turned off.')
          return true
        }
        if (!this.stickers.count()) {
          await reply(`No stickers saved yet. Reply to a sticker with ${this.config.commands.prefix}save to add one.`)
          return true
        }
        const sent = await this.stickers.send(sock, chat, command.args, raw)
        if (!sent) await reply('Could not send a sticker right now.')
        return true
      }
      case 'save': {
        if (!this.config.stickers.enabled || !this.stickers) {
          await reply('Stickers are turned off.')
          return true
        }
        if (!extracted.quoted || !extracted.quoted.sticker) {
          await reply('Reply to a sticker with this command to save it.')
          return true
        }
        try {
          const entry = await this.stickers.saveIncoming(extracted.quoted.sticker, {
            source: isGroup ? 'group' : 'dm',
          })
          await reply(entry ? 'Saved to the shared sticker library.' : 'That sticker could not be saved.')
        } catch (err) {
          this.log(`[stickers] save failed: ${err.message}`)
          await reply('That sticker could not be saved.')
        }
        return true
      }
      default:
        return false
    }
  }

  /**
   * Build the user turn text from text, caption, voice transcript, quoted
   * message and media notes. Returns { userText, storedText, imageDataUrl }.
   */
  async buildUserTurn(extracted) {
    const notes = []
    const hasAudio = Boolean(extracted.audio || (extracted.quoted && extracted.quoted.audio))

    if (hasAudio) {
      if (this.config.voice.enabled) {
        const voiceInput = {
          message: extracted.raw.message,
          key: extracted.raw.key,
          id: extracted.key && extracted.key.id,
          quoted: extracted.quoted,
        }
        const note = await this.transcribe.transcribeFor(voiceInput)
        if (note) notes.push(note)
      } else {
        notes.push('[The user sent or quoted a voice note, but voice transcription is turned off. Say briefly that you cannot listen to voice notes right now and ask them to type the message.]')
      }
    }

    let imageDataUrl = null
    if (extracted.image) {
      if (this.config.vision) {
        try {
          const buffer = await downloadMedia(extracted.image, 'image', { maxBytes: MAX_IMAGE_BYTES })
          const mime = extracted.image.mimetype || 'image/jpeg'
          imageDataUrl = `data:${mime};base64,${buffer.toString('base64')}`
        } catch (err) {
          this.log(`[ai] image download failed: ${err.message}`)
          notes.push('[The user sent an image, but it could not be downloaded.]')
        }
      } else {
        notes.push('[The user sent an image, but image understanding is turned off.]')
      }
    }

    if (extracted.type === 'videoMessage') {
      notes.push('[The user sent a video. You cannot watch videos; ask them to describe it or send a photo.]')
    }
    if (extracted.type === 'documentMessage') {
      notes.push('[The user sent a document. You cannot open attachments; ask them to paste the relevant text.]')
    }
    if (extracted.sticker) {
      notes.push('[The user sent a sticker.]')
    }

    if (extracted.quoted) {
      const quoted = extracted.quoted
      if (quoted.text) {
        notes.push(`[Replying to a message: "${quoted.text.slice(0, MAX_QUOTED_CHARS)}"]`)
      } else if (quoted.type === 'stickerMessage') {
        notes.push('[Replying to a sticker.]')
      } else if (quoted.type === 'imageMessage') {
        notes.push('[Replying to an image.]')
      } else if (quoted.type === 'videoMessage') {
        notes.push('[Replying to a video.]')
      } else if (quoted.type === 'documentMessage') {
        notes.push('[Replying to a document.]')
      }
    }

    const parts = []
    if (extracted.text) parts.push(extracted.text)
    for (const note of notes) parts.push(note)
    let userText = parts.join('\n')
    if (imageDataUrl && !userText) userText = '[The user sent an image.]'
    if (!userText && !imageDataUrl) return { userText: '', storedText: '', imageDataUrl: null }

    let storedText = userText
    if (imageDataUrl && userText !== '[The user sent an image.]') {
      storedText = `${userText}\n[The user sent an image.]`
    }
    return { userText, storedText, imageDataUrl }
  }

  async chatCompletion(messages) {
    const provider = this.config.provider
    const body = {
      model: provider.model,
      messages,
      max_tokens: provider.maxTokens,
    }
    if (provider.temperature !== null && provider.temperature !== undefined) {
      body.temperature = provider.temperature
    }

    let lastError = null
    for (let attempt = 0; attempt < 3; attempt++) {
      let res
      try {
        res = await this.fetchImpl(`${provider.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(provider.timeoutMs),
        })
      } catch (err) {
        lastError = new Error(`provider unreachable: ${err.message}`)
        if (attempt < 2) {
          await sleep(700 * (attempt + 1))
          continue
        }
        throw lastError
      }

      const raw = await res.text()
      let data = null
      try { data = JSON.parse(raw) } catch (_) {}

      if (res.ok) {
        const text = contentText(data).trim()
        if (!text) throw new Error('provider returned an empty reply')
        return text
      }

      const detail = (data && data.error && (data.error.message || data.error))
        || raw.slice(0, 300)
        || res.statusText
      lastError = new ProviderError(res.status, String(detail).slice(0, 400))
      const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599)
      if (retryable && attempt < 2) {
        await sleep(retryDelayMs(res.headers, attempt))
        continue
      }
      throw lastError
    }
    throw lastError || new Error('AI request failed')
  }

  async respond({ extracted, sock, raw }) {
    const { chat, isGroup } = extracted
    try {
      const { userText, storedText, imageDataUrl } = await this.buildUserTurn(extracted)
      if (!userText && !imageDataUrl) return

      const speaker = isGroup ? `[${extracted.senderName || 'Member'}]: ` : ''
      const modelText = `${speaker}${userText}`
      const historyText = `${speaker}${storedText}`

      const messages = [
        {
          role: 'system',
          content: buildSystemPrompt({
            config: this.config,
            isGroup,
            stickersCount: this.config.stickers.enabled && this.stickers ? this.stickers.count() : 0,
          }),
        },
        ...this.history.get(chat),
        {
          role: 'user',
          content: imageDataUrl
            ? [
                { type: 'text', text: modelText },
                { type: 'image_url', image_url: { url: imageDataUrl } },
              ]
            : modelText,
        },
      ]

      if (this.config.presence) {
        try { await sock.sendPresenceUpdate('composing', chat) } catch (_) {}
      }
      let reply
      try {
        reply = await this.chatCompletion(messages)
      } finally {
        if (this.config.presence) {
          try { await sock.sendPresenceUpdate('paused', chat) } catch (_) {}
        }
      }

      const stickerAsk = parseStickerToken(reply)
      if (stickerAsk && this.config.stickers.enabled && this.stickers) {
        if (this.stickers.count() > 0) {
          const sent = await this.stickers.send(sock, chat, stickerAsk.query, raw)
          if (sent) {
            this.history.append(chat, 'user', historyText)
            this.history.append(chat, 'assistant', '[sent a sticker]')
            this.log(`[ai] sent a sticker in ${isGroup ? 'group' : 'dm'}`)
            return
          }
          reply = "I couldn't send a sticker right now."
        } else {
          reply = "I don't have any stickers saved yet."
        }
      }

      const text = String(reply || '').trim()
      if (!text) return

      await sendText(sock, chat, text, raw)
      this.history.append(chat, 'user', historyText)
      this.history.append(chat, 'assistant', text.slice(0, 4000))
      this.log(`[ai] replied in ${isGroup ? 'group' : 'dm'} (${text.length} chars)`)
    } catch (err) {
      this.log(`[ai] failed: ${(err && err.message) || err}`)
      try {
        await sendText(sock, chat, "I'm having trouble thinking right now — please try again in a moment.", raw)
      } catch (_) {}
    }
  }

  async handle(raw, sock) {
    const keyId = raw && raw.key && raw.key.id
    if (keyId) {
      if (this.seen.has(String(keyId))) return
      this.seen.set(String(keyId), Date.now())
      if (this.seen.size > 1000) {
        const cutoff = Date.now() - 10 * 60 * 1000
        for (const [id, at] of this.seen) if (at < cutoff) this.seen.delete(id)
      }
    }

    // Cache voice-note media metadata early so quoted notes can be transcribed later.
    try { this.transcribe.remember(raw) } catch (_) {}

    const extracted = extractMessage(raw)
    if (!extracted) return
    if (!this.chatAllowed(extracted)) return
    if (!this.senderAllowed(raw, extracted)) return

    if (extracted.sticker && this.config.stickers.enabled && this.config.stickers.autosave && this.stickers) {
      this.stickers.saveIncoming(extracted.sticker, { source: extracted.isGroup ? 'group' : 'dm' })
        .catch((err) => this.log(`[stickers] save failed: ${err.message}`))
    }

    const command = this.parseCommand(extracted.text)
    if (command) {
      const handled = await this.runCommand(command, extracted, sock, raw)
      if (handled) return
    }

    if (extracted.isGroup && this.config.groups.mode !== 'all' && !isAddressedToBot(sock, extracted)) {
      return
    }

    if (!this.allowRate(extracted.chat)) {
      this.noticeRateLimit(extracted, sock, raw)
      return
    }

    await this.respond({ extracted, sock, raw })
  }
}

module.exports = {
  Agent,
  ProviderError,
  buildSystemPrompt,
  parseStickerToken,
  contentText,
}
