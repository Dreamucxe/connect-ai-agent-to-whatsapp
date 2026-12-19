'use strict'

/**
 * Shared WhatsApp connection state for /status and the Connect page.
 *
 * Keeps lifecycle diagnostics (connecting, open, conflicts, logout) in one
 * place so a failed connection is explained instead of just showing "offline".
 */

function blank() {
  return {
    open: false,
    connecting: false,
    closed: false,
    user: null,
    connectedAt: null,
    lastOpenAt: null,
    downSince: null,
    lastClose: null,
    conflictCount: 0,
    lastConflictAt: null,
    loggedOut: false,
  }
}

let state = blank()

function markConnecting(user) {
  state.connecting = true
  state.open = false
  state.closed = false
  if (user) state.user = user
  if (!state.downSince) state.downSince = Date.now()
  return state
}

function markOpen(user) {
  const now = Date.now()
  state.open = true
  state.connecting = false
  state.closed = false
  state.loggedOut = false
  state.downSince = null
  state.connectedAt = now
  state.lastOpenAt = now
  if (user) state.user = user
  return state
}

function markClose(details = {}) {
  const at = Number(details.at) || Date.now()
  const statusCode = Number(details.statusCode) || 0
  const error = String(details.error || '').slice(0, 200)
  state.open = false
  state.connecting = false
  state.closed = true
  if (!state.downSince) state.downSince = at
  state.lastClose = { at, statusCode, error }
  if (statusCode === 440 || /conflict/i.test(error)) {
    state.conflictCount += 1
    state.lastConflictAt = at
    if (state.loggedOut) state.loggedOut = false
  } else if (statusCode === 401) {
    state.loggedOut = true
  }
  return state
}

function status(now = Date.now()) {
  const downSeconds = !state.open && state.downSince
    ? Math.max(0, Math.round((now - state.downSince) / 1000))
    : 0
  let name = 'unpaired'
  if (state.open) name = 'connected'
  else if (state.connecting) name = 'connecting'
  else if (state.lastClose && (/conflict/i.test(state.lastClose.error || '') || state.lastClose.statusCode === 440)) name = 'conflict'
  else if (state.loggedOut) name = 'logged_out'
  else if (state.closed) name = 'disconnected'
  return {
    ...state,
    lastClose: state.lastClose ? { ...state.lastClose } : null,
    state: name,
    downSeconds,
  }
}

function reset() {
  state = blank()
}

module.exports = {
  markConnecting,
  markOpen,
  markClose,
  status,
  reset,
  _resetForTests: reset,
}
