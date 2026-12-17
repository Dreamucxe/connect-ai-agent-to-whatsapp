'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { HistoryStore } = require('../src/memory')

async function tmpFile() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'history-'))
  return path.join(dir, 'history.json')
}

test('history appends, trims to the limit and persists across reloads', async () => {
  const file = await tmpFile()
  const store = new HistoryStore({ file, limit: 4, log: () => {} })
  await store.load()

  for (let i = 0; i < 6; i++) store.append('chat-1', i % 2 ? 'assistant' : 'user', `message ${i}`)
  store.append('chat-1', 'system', 'ignored role')
  store.append('chat-1', 'user', '   ')
  store.append('chat-2', 'user', 'other chat')

  assert.equal(store.chatCount(), 2)
  assert.equal(store.get('chat-1').length, 4)
  assert.equal(store.get('chat-1')[0].content, 'message 2')
  await store.close()

  const reloaded = new HistoryStore({ file, limit: 4, log: () => {} })
  await reloaded.load()
  assert.equal(reloaded.chatCount(), 2)
  assert.equal(reloaded.get('chat-1').length, 4)
  assert.deepEqual(reloaded.get('chat-1').at(-1), { role: 'assistant', content: 'message 5' })

  reloaded.reset('chat-1')
  assert.equal(reloaded.get('chat-1').length, 0)
  await reloaded.close()
})

test('history tolerates a corrupt file', async () => {
  const file = await tmpFile()
  await fs.promises.writeFile(file, 'not json')
  const store = new HistoryStore({ file, limit: 4, log: () => {} })
  await store.load()
  assert.equal(store.chatCount(), 0)
  store.append('c', 'user', 'hi')
  await store.close()

  const reloaded = new HistoryStore({ file, limit: 4, log: () => {} })
  await reloaded.load()
  assert.equal(reloaded.get('c').length, 1)
})
