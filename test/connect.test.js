'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')

const connectionState = require('../src/connectionState')
const sessionSnapshot = require('../src/sessionSnapshot')
const pairing = require('../src/pairing')
const { createConnectPage } = require('../src/connectPage')
const { buildConfig } = require('../src/config')

const OWNER = '2348012345678'

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function fakeAuthDir(dataDir, phone = OWNER) {
  const auth = path.join(dataDir, 'auth')
  fs.mkdirSync(auth, { recursive: true })
  fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify({
    registered: true,
    me: { id: `${phone}:7@s.whatsapp.net` },
  }))
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(path.join(auth, `pre-key-${i}.json`), JSON.stringify({ id: i, key: 'x'.repeat(64) }))
  }
  return auth
}

function readCookie(response) {
  const raw = response.headers.get('set-cookie') || ''
  const match = raw.match(/wa_connect=([^;]+)/)
  return match ? decodeURIComponent(match[1]) : ''
}

function csrfFromSession(cookieValue) {
  const payload = cookieValue.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')
  const padded = payload + '==='.slice((payload.length + 3) % 4)
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')).csrf
}

test.afterEach(() => {
  connectionState._resetForTests()
  sessionSnapshot._resetForTests()
  pairing._resetForTests()
})

test('connection state tracks open, conflict, logout and disconnect', () => {
  connectionState.markConnecting()
  assert.equal(connectionState.status().state, 'connecting')
  connectionState.markOpen('2348012345678:9@s.whatsapp.net')
  let snap = connectionState.status()
  assert.equal(snap.state, 'connected')
  assert.equal(snap.open, true)
  assert.equal(snap.user, '2348012345678:9@s.whatsapp.net')

  connectionState.markClose({ statusCode: 401, error: 'Stream Errored (conflict)' })
  snap = connectionState.status()
  assert.equal(snap.state, 'conflict')
  assert.equal(snap.conflictCount, 1)
  assert.ok(snap.lastConflictAt)
  assert.equal(snap.loggedOut, false)

  connectionState.markClose({ statusCode: 401, error: 'Connection Failure' })
  snap = connectionState.status()
  assert.equal(snap.state, 'logged_out')
  assert.equal(snap.loggedOut, true)
  assert.equal(snap.conflictCount, 1)

  connectionState.markOpen('2348012345678:10@s.whatsapp.net')
  assert.equal(connectionState.status().loggedOut, false)
  assert.equal(connectionState.status().state, 'connected')

  connectionState.markClose({ statusCode: 428, error: 'Connection Closed' })
  snap = connectionState.status()
  assert.equal(snap.state, 'disconnected')
  assert.equal(snap.conflictCount, 1)
})

test('session snapshot is only saved while connected and restores safely', async () => {
  const dataDir = tempDir('wa-snap-')
  try {
    fakeAuthDir(dataDir)
    sessionSnapshot.configure({
      dataDir,
      authDirName: 'auth',
      archiveName: 'session.tgz',
      enabled: true,
      intervalMs: 15 * 60 * 1000,
      log: () => {},
      isPairing: () => false,
    })

    const refused = await sessionSnapshot.saveSnapshot()
    assert.equal(refused.ok, false)
    assert.equal(refused.skipped, 'not connected')
    assert.equal(fs.existsSync(path.join(dataDir, 'session.tgz')), false)

    connectionState.markOpen(`${OWNER}:1@s.whatsapp.net`)
    const saved = await sessionSnapshot.saveSnapshot({ force: true })
    assert.equal(saved.ok, true)
    assert.ok(saved.bytes > 0)
    assert.ok(fs.existsSync(path.join(dataDir, 'session.tgz')))

    fs.rmSync(path.join(dataDir, 'auth'), { recursive: true, force: true })
    const restored = await sessionSnapshot.restoreSession({ dataDir })
    assert.equal(restored.ok, true)
    assert.equal(restored.restored, true)
    const creds = JSON.parse(fs.readFileSync(path.join(dataDir, 'auth', 'creds.json'), 'utf8'))
    assert.equal(creds.registered, true)
    assert.match(creds.me.id, new RegExp(`^${OWNER}`))
    assert.ok(fs.existsSync(path.join(dataDir, 'auth', 'pre-key-0.json')))

    // An existing session always wins over the snapshot.
    fs.writeFileSync(path.join(dataDir, 'auth', 'creds.json'), JSON.stringify({ registered: false }))
    const keep = await sessionSnapshot.restoreSession({ dataDir })
    assert.equal(keep.skipped, 'existing session')
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'auth', 'creds.json'), 'utf8')).registered, false)

    // A corrupt archive is ignored, never extracted over the session.
    fs.rmSync(path.join(dataDir, 'auth'), { recursive: true, force: true })
    fs.writeFileSync(path.join(dataDir, 'session.tgz'), Buffer.from('not a gzip archive at all'.repeat(40)))
    const corrupt = await sessionSnapshot.restoreSession({ dataDir })
    assert.equal(corrupt.ok, false)
    assert.match(corrupt.error, /gzip/)
    assert.equal(fs.existsSync(path.join(dataDir, 'auth')), false)
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('pairing validates numbers, saved number and skip conditions', async () => {
  const dataDir = tempDir('wa-pair-')
  try {
    const config = buildConfig({
      OWNER_NUMBER: OWNER,
      AI_API_KEY: 'test-key',
      PAIR_NUMBERS: OWNER,
      AUTO_PAIR: 'on',
      DATA_DIR: dataDir,
    })
    pairing.configure({ config, log: () => {} })
    assert.equal(pairing.validatePhone('123').ok, false)
    assert.equal(pairing.validatePhone('2399999999999').ok, false)
    assert.match(pairing.validatePhone('2399999999999').error, /not allowed/)
    assert.deepEqual(pairing.validatePhone('+234 801 234 5678'), { ok: true, phone: OWNER })
    assert.equal(pairing.savedNumber(), OWNER)

    fakeAuthDir(dataDir, '2348011112222')
    assert.equal(pairing.savedNumber(), '2348011112222')

    const idle = pairing.statusPayload()
    assert.equal(idle.status, 'idle')
    assert.equal(idle.autoPair, true)
    assert.deepEqual(idle.allowedNumbers, [OWNER])

    const short = await pairing.startPairing('123')
    assert.equal(short.ok, false)
    assert.match(short.error, /country code/)

    assert.equal((await pairing.handleConnectionLost({ statusCode: 440, error: 'conflict' })).skipped, 'conflict')
    assert.equal((await pairing.handleConnectionLost({ statusCode: 428, error: 'Connection Closed' })).skipped, 'not logged out')

    const configOff = buildConfig({
      OWNER_NUMBER: OWNER,
      AI_API_KEY: 'test-key',
      AUTO_PAIR: 'off',
      DATA_DIR: dataDir,
    })
    pairing.configure({ config: configOff, log: () => {} })
    assert.equal(pairing.statusPayload().autoPair, false)
    assert.equal((await pairing.handleConnectionLost({ statusCode: 401, error: 'Connection Failure' })).skipped, 'disabled')
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('Connect page requires PIN, enforces CSRF and proxies pairing/reconnect', async () => {
  const dataDir = tempDir('wa-connect-')
  let reconnectCalls = 0
  let pairCalls = []
  const config = buildConfig({
    OWNER_NUMBER: OWNER,
    AI_API_KEY: 'test-key',
    CONNECT_PIN: '4821',
    PAIR_NUMBERS: OWNER,
    DATA_DIR: dataDir,
  })
  const manager = {
    getStatus: () => ({ state: 'logged_out', loggedOut: true, open: false, downSeconds: 5, conflictCount: 0 }),
    reconnect: () => {
      reconnectCalls += 1
      return { ok: true, message: 'Closing the current socket so the bot reconnects.' }
    },
  }
  const fakePairing = {
    statusPayload: () => ({ status: 'idle', active: false, autoPair: true, preferredNumber: OWNER, allowedNumbers: [OWNER] }),
    startPairing: async (phone) => {
      pairCalls.push(phone)
      if (phone !== OWNER) return { ok: false, error: 'That number is not allowed.' }
      return { ok: true }
    },
  }
  const fakeSnapshot = { status: () => ({ enabled: true, lastAt: null, lastError: null, intervalMinutes: 15 }) }
  const page = createConnectPage({ config, manager, pairing: fakePairing, snapshot: fakeSnapshot, log: () => {} })
  assert.equal(page.enabled, true)

  const server = http.createServer((req, res) => {
    Promise.resolve(page.handle(req, res)).then((handled) => {
      if (handled === false) {
        res.writeHead(404)
        res.end()
      }
    }).catch((err) => {
      res.writeHead(500)
      res.end(String(err.message))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  try {
    let res = await fetch(`${base}/connect`)
    assert.equal(res.status, 200)
    assert.match(await res.text(), /Enter the dashboard PIN/)

    res = await fetch(`${base}/connect/api/status`)
    assert.equal(res.status, 401)

    res = await fetch(`${base}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'pin=0000',
      redirect: 'manual',
    })
    assert.equal(res.status, 401)

    res = await fetch(`${base}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'pin=4821',
      redirect: 'manual',
    })
    assert.equal(res.status, 303)
    const session = readCookie(res)
    assert.ok(session)
    const csrf = csrfFromSession(session)
    assert.ok(csrf)

    res = await fetch(`${base}/connect`, { headers: { Cookie: `wa_connect=${encodeURIComponent(session)}` } })
    assert.equal(res.status, 200)
    const html = await res.text()
    assert.match(html, /Pairing code/)
    assert.match(html, new RegExp(`name="csrf" content="${csrf}"`))

    res = await fetch(`${base}/connect/api/status`, {
      headers: { Cookie: `wa_connect=${encodeURIComponent(session)}` },
    })
    assert.equal(res.status, 200)
    const status = await res.json()
    assert.equal(status.ok, true)
    assert.equal(status.connection.state, 'logged_out')
    assert.equal(status.pairing.preferredNumber, OWNER)

    res = await fetch(`${base}/connect/api/reconnect`, {
      method: 'POST',
      headers: { Cookie: `wa_connect=${encodeURIComponent(session)}`, 'Content-Type': 'application/json' },
      body: '{}',
    })
    assert.equal(res.status, 403)
    assert.equal(reconnectCalls, 0)

    res = await fetch(`${base}/connect/api/reconnect`, {
      method: 'POST',
      headers: {
        Cookie: `wa_connect=${encodeURIComponent(session)}`,
        'Content-Type': 'application/json',
        'X-CSRF': csrf,
      },
      body: '{}',
    })
    assert.equal(res.status, 200)
    assert.equal(reconnectCalls, 1)

    res = await fetch(`${base}/connect/api/pair`, {
      method: 'POST',
      headers: {
        Cookie: `wa_connect=${encodeURIComponent(session)}`,
        'Content-Type': 'application/json',
        'X-CSRF': csrf,
      },
      body: JSON.stringify({ phone: '2399999999999' }),
    })
    assert.equal(res.status, 400)
    assert.match((await res.json()).error, /not allowed/)

    res = await fetch(`${base}/connect/api/pair`, {
      method: 'POST',
      headers: {
        Cookie: `wa_connect=${encodeURIComponent(session)}`,
        'Content-Type': 'application/json',
        'X-CSRF': csrf,
      },
      body: JSON.stringify({ phone: OWNER }),
    })
    assert.equal(res.status, 200)
    assert.deepEqual(pairCalls, ['2399999999999', OWNER])

    res = await fetch(`${base}/connect/logout`, {
      method: 'POST',
      headers: {
        Cookie: `wa_connect=${encodeURIComponent(session)}`,
        'Content-Type': 'application/json',
        'X-CSRF': csrf,
      },
      body: '{}',
      redirect: 'manual',
    })
    assert.equal(res.status, 303)
    assert.match(res.headers.get('set-cookie') || '', /wa_connect=;.*Max-Age=0/)

    // Repeated wrong PINs are rate limited.
    for (let i = 0; i < 5; i += 1) {
      res = await fetch(`${base}/connect/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'pin=9999',
        redirect: 'manual',
      })
    }
    res = await fetch(`${base}/connect/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'pin=4821',
      redirect: 'manual',
    })
    assert.equal(res.status, 429)
  } finally {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
