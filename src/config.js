'use strict'

const path = require('path')

const ROOT = path.resolve(__dirname, '..')

function envText(source, name, fallback = '') {
  const value = source[name]
  if (value === undefined || value === '') return fallback
  return String(value).trim()
}

function envBool(source, name, fallback = false) {
  const raw = envText(source, name, '')
  if (!raw) return fallback
  return !/^(0|false|no|off|disabled)$/i.test(raw)
}

function envInt(source, name, fallback, min, max) {
  const raw = envText(source, name, '')
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function envList(source, name) {
  return envText(source, name, '')
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
}

/** Digits only. Optionally turns a local 0-prefixed number into E.164 digits. */
function normalizeNumber(raw, countryCode = '') {
  let digits = String(raw || '').replace(/[^0-9]/g, '')
  digits = digits.replace(/^00/, '')
  const code = String(countryCode || '').replace(/[^0-9]/g, '')
  if (code && /^0\d+$/.test(digits)) digits = code + digits.slice(1)
  return /^\d{8,15}$/.test(digits) ? digits : ''
}

function isLocalUrl(url) {
  try {
    const host = new URL(url).hostname
    return host === 'localhost'
      || host === '127.0.0.1'
      || host === '0.0.0.0'
      || host === '::1'
      || host === 'host.docker.internal'
  } catch (_) {
    return false
  }
}

function temperatureOf(source) {
  const raw = envText(source, 'AI_TEMPERATURE', '0.4').toLowerCase()
  if (!raw || raw === 'off' || raw === 'none' || raw === 'default') return null
  const value = Number(raw)
  return Number.isFinite(value) ? Math.min(2, Math.max(0, value)) : 0.4
}

function buildConfig(source = process.env) {
  const countryCode = envText(source, 'DEFAULT_COUNTRY_CODE', '').replace(/[^0-9]/g, '')
  const normalize = (raw) => normalizeNumber(raw, countryCode)
  const numbers = (name) => [...new Set(envList(source, name).map(normalize).filter(Boolean))]

  const baseUrl = envText(source, 'AI_BASE_URL', 'https://api.openai.com/v1').replace(/\/+$/, '')
  const model = envText(source, 'AI_MODEL', 'gpt-4o-mini')
  const dataDir = path.resolve(ROOT, envText(source, 'DATA_DIR', 'data'))

  return {
    root: ROOT,
    port: envInt(source, 'PORT', 3000, 0, 65535),
    dataDir,

    agent: {
      name: envText(source, 'AGENT_NAME', 'Nova').slice(0, 60),
      system: envText(source, 'AGENT_SYSTEM', ''),
    },

    provider: {
      baseUrl,
      apiKey: envText(source, 'AI_API_KEY', ''),
      model,
      visionModel: envText(source, 'AI_VISION_MODEL', model),
      temperature: temperatureOf(source),
      maxTokens: envInt(source, 'AI_MAX_TOKENS', 800, 32, 8000),
      timeoutMs: envInt(source, 'AI_TIMEOUT_MS', 60_000, 5000, 180_000),
    },

    access: {
      mode: envText(source, 'AI_ACCESS', 'owner').toLowerCase(),
      owners: numbers('OWNER_NUMBER'),
      allowed: numbers('AI_ALLOWED_NUMBERS'),
    },

    dms: envBool(source, 'AI_DMS', true),
    groups: {
      enabled: envBool(source, 'AI_GROUPS', true),
      mode: envText(source, 'AI_GROUP_MODE', 'mention').toLowerCase(),
      allowlist: envList(source, 'AI_GROUP_ALLOWLIST'),
    },

    vision: envBool(source, 'AI_VISION', true),

    imageFetch: {
      enabled: envBool(source, 'AI_IMAGE_FETCH', true),
      timeoutMs: envInt(source, 'AI_IMAGE_FETCH_TIMEOUT_MS', 12_000, 2_000, 30_000),
      maxBytes: envInt(source, 'AI_IMAGE_FETCH_MAX_BYTES', 15 * 1024 * 1024, 100_000, 25 * 1024 * 1024),
      maxSide: envInt(source, 'AI_IMAGE_FETCH_MAX_SIDE', 1600, 512, 2400),
      openverseToken: envText(source, 'AI_IMAGE_OPENVERSE_TOKEN', ''),
    },

    voice: {
      enabled: envBool(source, 'AI_VOICE', true),
    },

    stickers: {
      enabled: envBool(source, 'STICKERS', true),
      autosave: envBool(source, 'STICKER_AUTOSAVE', true),
      tags: envBool(source, 'STICKER_TAGS', true),
      max: envInt(source, 'STICKER_MAX', 300, 10, 5000),
    },

    history: {
      limit: envInt(source, 'HISTORY_LIMIT', 20, 2, 100),
    },

    rateLimit: {
      perMinute: envInt(source, 'AI_RATE_LIMIT', 8, 1, 120),
    },

    presence: envBool(source, 'SEND_PRESENCE', true),

    burst: {
      waitMs: envInt(source, 'BURST_WAIT_MS', 2500, 0, 15_000),
      maxWaitMs: envInt(source, 'BURST_MAX_WAIT_MS', 8000, 0, 60_000),
    },

    split: {
      enabled: envBool(source, 'SPLIT_REPLIES', true),
      maxChars: envInt(source, 'SPLIT_MAX_CHARS', 400, 100, 3500),
    },

    commands: {
      prefix: envText(source, 'PREFIX', '.'),
    },

    whatsapp: {
      pairingNumber: normalize(envText(source, 'PAIRING_NUMBER', '')),
    },

    connect: {
      pin: envText(source, 'CONNECT_PIN', ''),
      numbers: numbers('PAIR_NUMBERS'),
      autoPair: envBool(source, 'AUTO_PAIR', true),
    },

    snapshots: {
      enabled: envBool(source, 'SESSION_SNAPSHOT', true),
      intervalMs: envInt(source, 'SESSION_SNAPSHOT_MS', 15 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
    },

    watchdog: {
      enabled: envBool(source, 'SOCKET_WATCHDOG', true),
      downMs: envInt(source, 'SOCKET_DOWN_RESTART_MS', 120_000, 15_000, 3_600_000),
      conflictMs: envInt(source, 'CONFLICT_RESTART_MS', 15_000, 5000, 600_000),
    },
  }
}

/** Returns a list of human-readable configuration errors (empty when valid). */
function validateConfig(config) {
  const errors = []
  const { provider, access, groups } = config

  if (!provider.baseUrl) errors.push('AI_BASE_URL is empty. Set your provider URL, e.g. https://api.openai.com/v1')
  if (!provider.apiKey && !isLocalUrl(provider.baseUrl)) {
    errors.push('AI_API_KEY is missing. Copy .env.example to .env and add your provider key.')
  }
  if (!provider.model) errors.push('AI_MODEL is missing. Set the model name your provider expects.')

  if (!['owner', 'allowlist', 'all'].includes(access.mode)) {
    errors.push('AI_ACCESS must be "owner", "allowlist" or "all".')
  }
  const needsList = access.mode === 'owner' || access.mode === 'allowlist'
  if (needsList && !access.owners.length && !access.allowed.length) {
    errors.push('OWNER_NUMBER is missing. Set your WhatsApp number in international digits, e.g. 2348012345678.')
  }
  if (access.mode === 'owner' && !access.owners.length) {
    errors.push('AI_ACCESS=owner needs OWNER_NUMBER to be set.')
  }
  if (groups.enabled && !['mention', 'all'].includes(groups.mode)) {
    errors.push('AI_GROUP_MODE must be "mention" or "all".')
  }

  return errors
}

function summaryLines(config) {
  const lines = [
    `provider   ${config.provider.baseUrl} (model ${config.provider.model})`,
    `access     ${config.access.mode}${config.access.owners.length ? `, ${config.access.owners.length} owner number(s)` : ''}`,
    `voices     ${config.voice.enabled ? 'on' : 'off'} (speech-to-text via AI_VOICE_*)`,
    `vision     ${config.vision ? 'on' : 'off'}`,
    `pictures   ${config.imageFetch.enabled ? 'on (real images from Wikimedia, Wikipedia, Openverse and links)' : 'off'}`,
    `groups     ${config.groups.enabled ? config.groups.mode : 'off'}`,
    `stickers   ${config.stickers.enabled ? `on (max ${config.stickers.max})` : 'off'}`,
    `typing     ${config.presence ? 'auto typing on (composing/paused)' : 'off (no typing/recording indicators)'}`,
    `batching   ${config.burst.waitMs ? `waits ${config.burst.waitMs}ms for quick follow-ups (max ${config.burst.maxWaitMs}ms)` : 'off'}`,
    `split      ${config.split.enabled ? `on (short texts up to ${config.split.maxChars} chars)` : 'off'}`,
    `connect    ${config.connect.pin ? `page on (/connect), auto-pair ${config.connect.autoPair ? 'on' : 'off'}` : 'page off (set CONNECT_PIN to enable)'}`,
    `snapshots  ${config.snapshots.enabled ? `on (every ${Math.round(config.snapshots.intervalMs / 60000)} min while connected)` : 'off'}`,
    `data dir   ${config.dataDir}`,
  ]
  return lines
}

module.exports = {
  buildConfig,
  validateConfig,
  summaryLines,
  normalizeNumber,
  isLocalUrl,
}
