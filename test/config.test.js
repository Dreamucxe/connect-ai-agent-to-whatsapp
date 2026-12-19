'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  buildConfig,
  validateConfig,
  normalizeNumber,
  isLocalUrl,
} = require('../src/config')

test('normalizeNumber strips formatting and applies an optional country code', () => {
  assert.equal(normalizeNumber('+234 801 234 5678'), '2348012345678')
  assert.equal(normalizeNumber('08012345678', '234'), '2348012345678')
  assert.equal(normalizeNumber('002348012345678'), '2348012345678')
  assert.equal(normalizeNumber('abc'), '')
  assert.equal(normalizeNumber('123'), '')
})

test('isLocalUrl detects local providers', () => {
  assert.equal(isLocalUrl('http://localhost:11434/v1'), true)
  assert.equal(isLocalUrl('http://127.0.0.1:1234/v1'), true)
  assert.equal(isLocalUrl('https://api.openai.com/v1'), false)
  assert.equal(isLocalUrl('not a url'), false)
})

test('defaults are safe: owner-only, mention-only groups, no presence', () => {
  const config = buildConfig({})
  assert.equal(config.access.mode, 'owner')
  assert.equal(config.groups.mode, 'mention')
  assert.equal(config.presence, true)
  assert.equal(config.burst.waitMs, 2500)
  assert.equal(config.burst.maxWaitMs, 8000)
  assert.equal(config.split.enabled, true)
  assert.equal(config.split.maxChars, 400)
  assert.equal(config.vision, true)
  assert.equal(config.voice.enabled, true)
  assert.equal(config.stickers.enabled, true)

  const errors = validateConfig(config)
  assert.ok(errors.some((error) => /AI_API_KEY/.test(error)))
  assert.ok(errors.some((error) => /OWNER_NUMBER/.test(error)))
})

test('a complete configuration validates', () => {
  const config = buildConfig({
    OWNER_NUMBER: '2348012345678',
    AI_API_KEY: 'test-key',
  })
  assert.deepEqual(validateConfig(config), [])
  assert.deepEqual(config.access.owners, ['2348012345678'])
})

test('local providers work without an API key', () => {
  const config = buildConfig({
    OWNER_NUMBER: '2348012345678',
    AI_BASE_URL: 'http://127.0.0.1:11434/v1',
    AI_MODEL: 'llama3.1',
  })
  assert.deepEqual(validateConfig(config), [])
})

test('AI_ACCESS=all needs no owner number', () => {
  const config = buildConfig({
    AI_ACCESS: 'all',
    AI_API_KEY: 'test-key',
  })
  assert.deepEqual(validateConfig(config), [])
})

test('AI_ACCESS=owner still requires OWNER_NUMBER', () => {
  const config = buildConfig({
    AI_ACCESS: 'owner',
    AI_API_KEY: 'test-key',
  })
  assert.ok(validateConfig(config).some((error) => /OWNER_NUMBER/.test(error)))
})

test('invalid access mode and group mode are rejected', () => {
  const config = buildConfig({
    OWNER_NUMBER: '2348012345678',
    AI_API_KEY: 'test-key',
    AI_ACCESS: 'everyone',
    AI_GROUP_MODE: 'sometimes',
  })
  const errors = validateConfig(config)
  assert.ok(errors.some((error) => /AI_ACCESS/.test(error)))
  assert.ok(errors.some((error) => /AI_GROUP_MODE/.test(error)))
})

test('auto typing is on by default and SEND_PRESENCE=off disables it', () => {
  assert.equal(buildConfig({}).presence, true)
  assert.equal(buildConfig({ SEND_PRESENCE: 'off' }).presence, false)
  assert.equal(buildConfig({ SEND_PRESENCE: 'on' }).presence, true)
})

test('temperature can be omitted with "none"', () => {
  assert.equal(buildConfig({}).provider.temperature, 0.4)
  assert.equal(buildConfig({ AI_TEMPERATURE: 'none' }).provider.temperature, null)
  assert.equal(buildConfig({ AI_TEMPERATURE: '0.9' }).provider.temperature, 0.9)
})

test('owner numbers accept a local format when DEFAULT_COUNTRY_CODE is set', () => {
  const config = buildConfig({
    OWNER_NUMBER: '08012345678',
    DEFAULT_COUNTRY_CODE: '234',
  })
  assert.deepEqual(config.access.owners, ['2348012345678'])
})

test('allowlist numbers are normalized and deduplicated', () => {
  const config = buildConfig({
    AI_ACCESS: 'allowlist',
    AI_ALLOWED_NUMBERS: '+234 809 999 9999, 2348099999999',
  })
  assert.deepEqual(config.access.allowed, ['2348099999999'])
})

test('connect page, auto-pair, snapshots and watchdog have safe defaults', () => {
  const config = buildConfig({})
  assert.equal(config.connect.pin, '')
  assert.equal(config.connect.autoPair, true)
  assert.deepEqual(config.connect.numbers, [])
  assert.equal(config.snapshots.enabled, true)
  assert.equal(config.snapshots.intervalMs, 15 * 60 * 1000)
  assert.equal(config.watchdog.enabled, true)
  assert.equal(config.whatsapp.pairingNumber, '')

  const custom = buildConfig({
    CONNECT_PIN: ' 4821 ',
    PAIR_NUMBERS: '2348012345678, 2348098765432',
    AUTO_PAIR: 'off',
    SESSION_SNAPSHOT: 'off',
    SESSION_SNAPSHOT_MS: '600000',
    SOCKET_WATCHDOG: 'off',
  })
  assert.equal(custom.connect.pin, '4821')
  assert.equal(custom.connect.autoPair, false)
  assert.deepEqual(custom.connect.numbers, ['2348012345678', '2348098765432'])
  assert.equal(custom.snapshots.enabled, false)
  assert.equal(custom.snapshots.intervalMs, 600000)
  assert.equal(custom.watchdog.enabled, false)

  const behavior = buildConfig({
    SEND_PRESENCE: 'off',
    BURST_WAIT_MS: '0',
    BURST_MAX_WAIT_MS: '5000',
    SPLIT_REPLIES: 'off',
    SPLIT_MAX_CHARS: '250',
  })
  assert.equal(behavior.presence, false)
  assert.equal(behavior.burst.waitMs, 0)
  assert.equal(behavior.burst.maxWaitMs, 5000)
  assert.equal(behavior.split.enabled, false)
  assert.equal(behavior.split.maxChars, 250)
})
