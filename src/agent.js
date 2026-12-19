'use strict'

/**
 * The agent: turns WhatsApp messages into model calls and replies.
 *
 * Supports any OpenAI-compatible /chat/completions provider, voice-note
 * transcription, image input, per-chat history, a shared sticker library and
 * a small set of owner/member commands.
 */

const transcribe = require('./transcribe')
const imageFetch = require('./imageFetch')
const {
  extractMessage,
  identitiesOf,
  isAddressedToBot,
  splitReply,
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
  '- Reply with text only, except for the sticker and picture tags when those features are enabled. Never claim to have sent a voice note and never ask to send one.',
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

function pictureRules() {
  return [
    '- Real pictures: you CAN fetch and send real existing pictures, photos, diagrams or illustrations from the web or from a link.',
    '- When the user asks for a picture, photo, image or diagram ("get a picture of ...", "send a photo of ...", "I want a picture from this", "picture of this"), or when a real image or diagram would clearly help explain something complex, include a tag like [picture: short specific search query] or [picture: https://link] in your reply. You may write a short reply as well: the tag is removed and the picture is sent automatically.',
    '- Use [picture: ...] only for real existing pictures. Never claim you generated a picture, never invent a source, and do not add the tag when no picture is needed. If the user asks for an imaginary or artistic drawing, say briefly that you can only send real existing pictures.',
  ].join('\n')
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
  if (config.imageFetch && config.imageFetch.enabled) parts.push(pictureRules())
  return parts.join('\n\n')
}

function parseStickerToken(text) {
  const match = String(text || '').trim().match(/^\[sticker(?::\s*([^\]\n]{1,80}))?\]\s*$/i)
  return match ? { query: String(match[1] || '').trim() } : null
}

function parsePictureToken(text) {
  const value = String(text || '')
  const match = value.match(/\[(?:picture|image)(?:\s*:\s*([^\]\n]{0,300}))?\]/i)
  if (!match) return null
  const query = String(match[1] || '').trim()
  const rest = `${value.slice(0, match.index)}${value.slice(match.index + match[0].length)}`
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { query, text: rest }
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
    images = null,
  }) {
    this.config = config
    this.history = history
    this.stickers = stickers
    this.log = log
    this.fetchImpl = fetchImpl
    this.transcribe = transcribeImpl
    this.images = images || imageFetch.createImageFetcher({ config, fetchImpl, log })
    this.seen = new Map()
    this.rate = new Map()
    this.rateNotices = new Map()
    this.batches = new Map()
  }

  /** Stop pending burst timers (called on shutdown). */
  stop() {
    for (const batch of this.batches.values()) {
      if (batch.timer) clearTimeout(batch.timer)
    }
    this.batches.clear()
  }

  /**
   * Hold a message briefly so quick follow-ups from the same chat are answered
   * in one model call instead of one reply per message.
   */
  enqueue(extracted, sock, raw) {
    const chat = extracted.chat
    const waitMs = Number(this.config.burst && this.config.burst.waitMs) || 0
    if (waitMs <= 0) return false
    const maxWaitMs = Math.max(waitMs, Number(this.config.burst.maxWaitMs) || waitMs)
    let batch = this.batches.get(chat)
    if (!batch) {
      batch = { items: [], timer: null, startedAt: Date.now() }
      this.batches.set(chat, batch)
    }
    batch.items.push({ extracted, sock, raw })
    if (batch.timer) clearTimeout(batch.timer)
    const elapsed = Date.now() - batch.startedAt
    const remaining = Math.max(0, maxWaitMs - elapsed)
    const delay = Math.min(waitMs, remaining)
    batch.timer = setTimeout(() => {
      this.flushBatch(chat).catch((err) => {
        this.log(`[ai] batch failed: ${(err && err.message) || err}`)
      })
    }, delay)
    return true
  }

  async flushBatch(chat) {
    const batch = this.batches.get(chat)
    if (!batch) return
    this.batches.delete(chat)
    if (batch.timer) clearTimeout(batch.timer)
    const items = batch.items.slice()
    if (!items.length) return
    const last = items[items.length - 1]
    if (!this.allowRate(chat)) {
      this.noticeRateLimit(last.extracted, last.sock, last.raw)
      return
    }
    await this.respond({ extracted: last.extracted, sock: last.sock, raw: last.raw, items })
  }

  /** Send a reply, splitting long text into several short messages. */
  async sendReply(sock, chat, text, raw) {
    const split = this.config.split || { enabled: false, maxChars: 3500 }
    if (!split.enabled || split.maxChars >= 3500) {
      await sendText(sock, chat, text, raw)
      return 1
    }
    const pieces = splitReply(text, split.maxChars)
    for (let i = 0; i < pieces.length; i += 1) {
      await sendText(sock, chat, pieces[i], i === 0 ? raw : undefined)
    }
    return pieces.length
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
      `${p}image [query] — fetch and send a real picture from the web or a link`,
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
      case 'image':
      case 'picture': {
        if (!this.images || !this.images.enabled) {
          await reply('Picture fetching is turned off.')
          return true
        }
        try {
          const result = await this.images.findImage({
            query: command.args,
            text: extracted.text,
            quotedText: (extracted.quoted && extracted.quoted.text) || '',
            history: this.history.get(chat),
          })
          await sock.sendMessage(chat, {
            image: result.buffer,
            mimetype: result.mimetype || 'image/jpeg',
            caption: result.caption || '',
          }, { quoted: raw })
          this.log(`[ai] sent a picture in ${isGroup ? 'group' : 'dm'} (${result.source || 'web'})`)
        } catch (err) {
          this.log(`[ai] picture fetch failed: ${(err && err.message) || err}`)
          await reply("I couldn't find a real picture for that right now.")
        }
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

  async respond({ extracted, sock, raw, items = null }) {
    const list = items && items.length ? items : [{ extracted, sock, raw }]
    const last = list[list.length - 1]
    const lastExtracted = last.extracted || extracted
    const { chat } = lastExtracted
    const isGroup = list.some((item) => item.extracted && item.extracted.isGroup)
    const targetSock = last.sock || sock
    const targetRaw = last.raw || raw
    try {
      const turns = []
      for (const item of list) {
        const turn = await this.buildUserTurn(item.extracted)
        if (!turn.userText && !turn.imageDataUrl) continue
        const speaker = item.extracted.isGroup ? `[${item.extracted.senderName || 'Member'}]: ` : ''
        turns.push({
          modelText: `${speaker}${turn.userText}`,
          historyText: `${speaker}${turn.storedText}`,
          imageDataUrl: turn.imageDataUrl,
        })
      }
      if (!turns.length) return

      const modelText = turns.map((turn) => turn.modelText).join('\n')
      const historyText = turns.map((turn) => turn.historyText).join('\n')
      const images = turns.map((turn) => turn.imageDataUrl).filter(Boolean)
      const userContent = images.length
        ? [
            { type: 'text', text: modelText },
            ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
          ]
        : modelText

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
        { role: 'user', content: userContent },
      ]

      if (this.config.presence) {
        try { await targetSock.sendPresenceUpdate('composing', chat) } catch (_) {}
      }
      try {
        let reply = await this.chatCompletion(messages)

        const stickerAsk = parseStickerToken(reply)
        if (stickerAsk && this.config.stickers.enabled && this.stickers) {
          if (this.stickers.count() > 0) {
            const sent = await this.stickers.send(targetSock, chat, stickerAsk.query, targetRaw)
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

        if (this.images && this.images.enabled) {
          const pictureAsk = parsePictureToken(reply)
          if (pictureAsk) {
            const ownParts = []
            const quotedParts = []
            for (const item of list) {
              const ex = item.extracted || {}
              if (ex.text) ownParts.push(ex.text)
              if (ex.quoted && ex.quoted.text) quotedParts.push(ex.quoted.text)
            }
            let sentPicture = null
            try {
              sentPicture = await this.images.findImage({
                query: pictureAsk.query,
                text: ownParts.join('\n'),
                quotedText: quotedParts.join('\n'),
                history: this.history.get(chat),
                userPrompt: turns.map((turn) => turn.modelText).join('\n'),
              })
            } catch (err) {
              this.log(`[ai] picture fetch failed: ${(err && err.message) || err}`)
            }
            let historyReply = pictureAsk.text
            if (sentPicture) {
              const imagePart = {
                image: sentPicture.buffer,
                mimetype: sentPicture.mimetype || 'image/jpeg',
                caption: sentPicture.caption || '',
              }
              if (pictureAsk.text) {
                await this.sendReply(targetSock, chat, pictureAsk.text, targetRaw)
                await targetSock.sendMessage(chat, imagePart)
              } else {
                await targetSock.sendMessage(chat, imagePart, { quoted: targetRaw })
              }
              historyReply = `${pictureAsk.text ? `${pictureAsk.text}\n` : ''}[sent a real picture: ${sentPicture.title || 'picture'}]`
              this.log(`[ai] sent a picture in ${isGroup ? 'group' : 'dm'} (${sentPicture.source || 'web'})`)
            } else {
              const failure = pictureAsk.text
                ? `${pictureAsk.text}\nI couldn't find a real picture for that right now.`
                : "I couldn't find a real picture for that right now."
              await this.sendReply(targetSock, chat, failure, targetRaw)
              historyReply = `${pictureAsk.text ? `${pictureAsk.text}\n` : ''}[could not fetch a picture]`
            }
            this.history.append(chat, 'user', historyText)
            this.history.append(chat, 'assistant', historyReply.slice(0, 4000))
            return
          }
        }

        const text = String(reply || '').trim()
        if (!text) return

        const parts = await this.sendReply(targetSock, chat, text, targetRaw)
        this.history.append(chat, 'user', historyText)
        this.history.append(chat, 'assistant', text.slice(0, 4000))
        this.log(`[ai] replied in ${isGroup ? 'group' : 'dm'} (${text.length} chars${parts > 1 ? `, ${parts} parts` : ''})`)
      } finally {
        if (this.config.presence) {
          try { await targetSock.sendPresenceUpdate('paused', chat) } catch (_) {}
        }
      }
    } catch (err) {
      this.log(`[ai] failed: ${(err && err.message) || err}`)
      try {
        await sendText(targetSock, chat, "I'm having trouble thinking right now — please try again in a moment.", targetRaw)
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

    if (this.enqueue(extracted, sock, raw)) return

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
  parsePictureToken,
  contentText,
}
