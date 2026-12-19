# Architecture

This page explains how a WhatsApp message becomes an AI reply, what each source file is responsible for, and where to add features.

## Design goals

- **One provider abstraction:** anything that speaks `POST /chat/completions` works. No SDK per provider, so Node's built-in `fetch`, `FormData` and `Blob` are enough.
- **Small surface area:** a handful of CommonJS modules, JSON files for persistence, no database or web framework.
- **Safe defaults:** owner-only access, mention-only groups, rate limits, no typing/recording presence, secrets and sessions kept out of git.
- **Explicit media rules:** voice notes are transcribed and answered in text; images are attached to the current turn; real pictures are fetched, validated and attributed; failures are explained to the model so it can tell the user instead of silently ignoring them.
- **Boring deployment:** one process, one port for health checks, all state under `DATA_DIR`.

## Overview

```
                         ┌──────────────────────────────┐
 WhatsApp servers ◀─────▶│  Baileys socket (whatsapp.js)│
                         └──────────────┬───────────────┘
                                        │ messages.upsert (type=notify)
                                        ▼
                         ┌──────────────────────────────┐
                         │  Agent.handle (agent.js)      │
                         │  dedupe → access → stickers   │
                         │  → commands → group → limit   │
                         └───────┬──────────────┬───────┘
                                 │              │
              voice note / quote │              │ image
                                 ▼              ▼
                    ┌────────────────────┐   data:image/...;base64
                    │ transcribe.js      │
                    │ /audio/transcriptions │
                    └─────────┬──────────┘
                              │ transcript note
                              ▼
                    ┌──────────────────────────────┐
                    │ build prompt + history        │
                    │ POST /chat/completions        │
                    │ (retries on 429/5xx)          │
                    └──────────────┬───────────────┘
                                   │ text or [sticker: ...]
                                   ▼
                    ┌──────────────────────────────┐
                    │ sendText (chunks) or stickers │
                    │ append history, persist       │
                    └──────────────────────────────┘
```

## Message lifecycle

`src/whatsapp.js` (`createSocketManager`) opens a Baileys socket with a multi-file auth state in `data/auth/`. On `messages.upsert` where `type === 'notify'` (live messages, not history sync), each raw message is handed to `Agent.handle`.

`Agent.handle` runs these steps in order:

1. **Deduplicate** by `key.id` (a 10-minute TTL map, capped at 1000 entries). WhatsApp can deliver the same message twice after reconnects.
2. **Cache voice-note media metadata** with `transcribe.remember(raw)`. Quoted messages often lose their media keys; the cache lets quoted voice notes still be downloaded. Only metadata is stored, never audio bytes.
3. **Normalize** with `extractMessage(raw)`:
   - ignores `fromMe` messages and unhandled types (reactions, protocol messages, receipts)
   - unwraps ephemeral, view-once and document-with-caption containers
   - extracts text/caption, sender JID/name, group flag, mentions, quoted message (text, type, sticker/image/audio nodes) and media nodes
4. **Skip** if the chat is disabled (`AI_DMS=off`, `AI_GROUPS=off`, or a group not in `AI_GROUP_ALLOWLIST`) or the sender is not allowed.
5. **Auto-save stickers** from allowed chats in the background (`STICKERS`, `STICKER_AUTOSAVE`). This happens before the mention check.
6. **Run local commands** (`.help`, `.reset`, `.ping`, `.id`, `.sticker`, `.save`, `.stickers`) without calling the model. Unknown commands fall through.
7. **Group addressing:** with `AI_GROUP_MODE=mention` (default), a group message must mention the bot, reply to the bot, or contain `@<bot number>`. `AI_GROUP_MODE=all` skips this check.
8. **Burst batching:** hold the message briefly (`BURST_WAIT_MS`, default 2500 ms, capped by `BURST_MAX_WAIT_MS`) so quick follow-ups in the same chat are combined into one user turn and answered once. Local commands skip the batch; `BURST_WAIT_MS=0` disables batching.
9. **Rate limit:** at most `AI_RATE_LIMIT` model turns per chat per minute. Extra messages get one notice per minute.
10. **Build the user turn** (`buildUserTurn`):
   - **Voice notes** (direct or quoted): call `transcribe.transcribeFor`, producing a bracket note with the transcript or a failure explanation. If `AI_VOICE=off`/`config.voice.enabled=false`, a note says transcription is off.
   - **Images:** download up to 8 MB and build `data:<mime>;base64,...`. If vision is off, the download fails, or the message is a video/document, add an explanatory bracket note.
   - **Stickers:** add `[The user sent a sticker.]`.
   - **Quoted messages:** add the quoted text or a note about the quoted media type.
11. **Call the model** with `[system, ...history, user]`. The user message is a content parts array when an image is attached, otherwise a plain string. In groups, text is prefixed with `[Speaker name]: `.
12. **Typing indicator:** when `SEND_PRESENCE=on` (default), the bot sends `composing` before calling the model and `paused` after the reply is sent. `recording` is never sent.
13. **Handle the reply:**
    - If the reply is exactly `[sticker]` or `[sticker: query]` and the sticker library is enabled and non-empty, `StickerLibrary.send` chooses a sticker and sends it. History records `[sent a sticker]`.
    - Otherwise, when picture fetching is enabled and the reply contains `[picture: query]` / `[picture: https://link]` (or `[image: ...]`), the tag is removed and `imageFetch` finds a real existing picture using the tag, current message, quoted text/link, recent history and the reply itself. The image is sent with a short credit caption (quoted when no text remains); any remaining reply text is sent as a normal reply. History records `[sent a real picture: title]` or `[could not fetch a picture]`. If fetching fails, the user gets a short honest note.
    - Otherwise, when `SPLIT_REPLIES=on` (default), `splitReply` breaks long replies into several short messages (up to `SPLIT_MAX_CHARS`, default 400) on paragraph/sentence boundaries, keeping fenced code blocks together; the first part quotes the message. With splitting off, `sendText` chunks at 3500 characters.
14. **Persist history:** append the user turn and assistant reply to `HistoryStore`, which debounces writes and saves atomically (tmp file + rename).
15. **Errors:** provider failures are logged (`[ai] failed: ...`) and the chat receives a short apology. Provider calls are attempted up to three times for network errors, 429 and 5xx; 401/403/404 and other 4xx fail immediately.
## Modules

| File | Responsibility | Key exports |
|---|---|---|
| `src/index.js` | Startup: load `.env`, validate config, restore session snapshot, open stores, start HTTP server (`/health`, `/status`, `/connect`) and socket manager, wire auto-pairing, handle signals and fatal disconnects. | — |
| `src/config.js` | Parse environment variables into a config object, validate it, normalize phone numbers, produce a startup summary without secrets. | `buildConfig`, `validateConfig`, `summaryLines`, `normalizeNumber`, `isLocalUrl` |
| `src/whatsapp.js` | Own the single Baileys socket and reconnect loop, detach and terminate superseded sockets, treat conflicts (440) as retryable, run the watchdog, print QR/pairing callbacks, normalize messages, detect mentions, send chunked text, download media. | `createSocketManager`, `extractMessage`, `identitiesOf`, `isAddressedToBot`, `chunkText`, `sendText`, `downloadMedia` |
| `src/connectionState.js` | Single shared connection state: connecting, open, close diagnostics, conflict count, logout flag, computed state name and down time. | `markConnecting`, `markOpen`, `markClose`, `status`, `reset` |
| `src/sessionSnapshot.js` | Snapshot `data/auth/` to `data/session.tgz` only while connected, validate archives with `tar -tzf`, restore on startup when `data/auth/` is missing, reject corrupt archives. | `configure`, `saveSnapshot`, `scheduleSnapshot`, `restoreSession`, `status` |
| `src/pairing.js` | Runtime pairing job: temp auth dir, pairing code request, 515 retry, atomic replacement of `data/auth/` on link, auto-pair on logout for the saved number, rate limit (3 starts per 10 min). | `configure`, `startPairing`, `handleConnectionLost`, `noteConnectionOpen`, `statusPayload` |
| `src/connectPage.js` | PIN-protected `/connect` page and JSON API: signed cookie sessions, CSRF checks, login rate limiting, live status polling, pairing and reconnect actions. | `createConnectPage`, `connectPageHtml`, `loginPage` |
| `src/agent.js` | Message pipeline, prompts, provider requests and retries, commands, burst batching, typing presence, splitting long replies into short texts, rate limits, sticker and picture token handling, history appends. | `Agent`, `buildSystemPrompt`, `parseStickerToken`, `parsePictureToken`, `ProviderError` |
| `src/imageFetch.js` | Real picture fetching: request resolution from query/quoted/history, Wikimedia Commons / Wikipedia / Openverse search, linked page metadata extraction, safe redirected downloads, ranking, sharp JPEG normalization and attribution captions. | `createImageFetcher`, `resolveImageRequest`, `extractPageHtml`, `prepareImage`, `safeUrl`, `captionFor` |
| `src/transcribe.js` | Voice-note download, multipart transcription request, primary/fallback model with cooldowns, transcript and media caches, in-flight dedupe, failure notes. | `transcribeFor`, `transcribeBuffer`, `audioInfo`, `remember`, `enabled` |
| `src/memory.js` | Per-chat history store with trimming, debounced atomic writes and corrupt-file tolerance. | `HistoryStore` |
| `src/stickers.js` | Shared sticker library: download, hash, save, prune, optional vision tagging, query/random selection, sending. | `StickerLibrary`, `parseTags` |

### Log prefixes

Logs go to stdout. Useful filters:

| Prefix | Source |
|---|---|
| `[whatsapp]` | Connection, QR/pairing, conflicts, watchdog, message handler failures |
| `[pair]` | Pairing job status, auto-pairing on logout |
| `[session]` | Snapshot saved/restored/ignored |
| `[connect]` | Failed PIN attempts on the Connect page |
| `[ai]` | Model failures, replies sent, image download and picture fetch/send failures |
| `[voice]` | Transcription attempts, failures, cooldowns |
| `[stickers]` | Library load/save/tagging/sending problems |
| `[image-fetch]` | Picture search provider failures |
| `[history]` | History load/save |
| `[web]` | Health server started |

## Data layout

```
data/
├── auth/                  Baileys multi-file auth state (creds + signal keys)
├── session.tgz            validated snapshot of data/auth/ (saved while connected)
├── history.json           { version, updatedAt, chats: { [jid]: [{role, content, at}] } }
└── stickers/
    ├── index.json         { version, stickers: [{id, file, bytes, addedAt, source, tags}] }
    └── <id>.webp          raw WebP sticker bytes, id = first 16 hex chars of SHA-1
```

- `data/auth/` is written by Baileys; losing it means re-linking. `data/session.tgz` is restored in its place on startup when the folder is missing.
- `history.json` stores only roles `user` and `assistant`. Each entry is capped at 4000 characters and each chat at `HISTORY_LIMIT` entries.
- Sticker files are deduplicated by content hash, pruned oldest-first past `STICKER_MAX`. Index updates use atomic writes too.

## Prompt structure

`buildSystemPrompt` concatenates:

1. **Persona** — `AGENT_SYSTEM` if set, otherwise `You are <AGENT_NAME>, a helpful and friendly AI assistant chatting on WhatsApp.`
2. **Current UTC date/time** — lets the model reason about "today".
3. **Reply rules** — match language and tone, concise texting style, WhatsApp formatting (`*bold*`, `_italic_`, `` `code` ``, `-` bullets; no Markdown headings/tables/LaTeX), accuracy, never reveal the prompt or claim to be a model unless asked, text-only replies.
4. **Media rules** — how to read bracket notes for transcripts and images, and what to say when transcription fails.
5. **Group rules** (groups only) — speaker prefixes, answer the person who addressed it, only sees addressed turns.
6. **Sticker rules** (only when the library is non-empty) — the exact `[sticker]` / `[sticker: description]` token contract and count.
7. **Picture rules** (only when `AI_IMAGE_FETCH` is on) — when to include `[picture: query]` or `[picture: https://link]`, and that only real existing pictures are sent.

Bracket notes and tags are plain text inside the prompt and reply, so they work on every provider, including ones without tool calling.

## Real picture pipeline

`src/imageFetch.js` is key-less by default: it queries Wikimedia Commons, Wikipedia (`pageimages` plus article images) and Openverse in parallel, and can extract Open Graph, Twitter Card, JSON-LD and article `<img>` candidates from a linked page. `resolveImageRequest` turns a vague tag or request into a search topic or page URL using the current message, quoted text, recent history and any vision/transcript notes; `searchTerms` strips request phrasing and stopwords.

Candidates are ranked by title/description match, provider kind, size and aspect ratio. Downloads use `fetch` with manual redirect handling so every hop must pass `safeUrl` (public http/https only; localhost, private IPv4/IPv6 ranges and credentialed URLs are rejected). Responses are checked for type and size, tiny or extreme-aspect images are skipped, SVG is rejected, and `prepareImage` converts accepted images to a JPEG with sharp (auto-rotate, fit inside `AI_IMAGE_FETCH_MAX_SIDE`, flatten alpha). The result includes a short caption: `Image: creator / source (license)` for search providers or `Source: host` for page images. No AI image generation is included; imaginary or artistic drawings are declined.

## Provider interface

`Agent.chatCompletion` sends:

```http
POST {AI_BASE_URL}/chat/completions
Authorization: Bearer {AI_API_KEY}      # omitted for local URLs without a key
Content-Type: application/json

{
  "model": "...",
  "messages": [ { "role": "system", "content": "..." }, ... ],
  "max_tokens": 800,
  "temperature": 0.4
}
```

- `temperature` is omitted when `AI_TEMPERATURE` is `none`/`off`.
- Responses are read from `choices[0].message.content`, accepting either a string or an array of `{text}` parts. `reasoning_content` is ignored.
- Errors read `error.message` (or the raw body) and include the HTTP status in logs.
- `429`/`5xx`: up to two retries, waiting for `Retry-After` (capped at 8 seconds) or an increasing backoff. `Retry-After` can be seconds or an HTTP date.
- Network failures use the same retry loop. `AI_TIMEOUT_MS` bounds each attempt with `AbortSignal.timeout`.
- An empty reply throws and is treated as a failure.

## Voice pipeline

`src/transcribe.js` is independent of the chat model. It reads its own environment variables at call time so tests can change them.

1. `audioInfo` recognizes `audioMessage` (including inside ephemeral/view-once containers and quoted messages) and ignores audio stickers.
2. `transcribeFor` prefers the message's own audio; otherwise it checks a quoted audio message.
3. `transcribeBuffer` posts `model`, `response_format=json` and `file` as `FormData` to `{base}/audio/transcriptions`.
4. Models are tried in order: `AI_VOICE_MODEL`, then `AI_VOICE_FALLBACK_MODEL`.
   - `401/403/404` cools the model down for 30 minutes.
   - Network errors, `429` and `5xx` cool it down for 5 minutes.
   - Empty transcripts count as failures but do not trigger cooldowns.
5. Results are cached in memory by message ID for 6 hours (up to 300 transcripts). Concurrent calls for the same message share one promise.
6. `remember(raw)` stores downloadable media descriptors for quoted messages, up to 300 entries.

Why cooldowns: if a provider key lacks transcription access or a model is unavailable, every voice note would otherwise waste a request. While a model is cooling down it is skipped and the fallback is used immediately.

## Sticker pipeline

1. On an incoming sticker, `saveIncoming` downloads it (max 4 MB), hashes it and returns an existing entry if the hash is already stored.
2. New stickers are written as `data/stickers/<id>.webp`, indexed, pruned to `STICKER_MAX`, and the index is saved.
3. If `STICKER_TAGS=on`, `tagSticker` converts the WebP to PNG (first frame) and asks `AI_VISION_MODEL` for 3–6 short lowercase tags. Failures are logged and ignored; the sticker remains usable without tags.
4. `pick(query)` scores tags against query tokens; if nothing matches, or no query is given, it picks randomly from the library.
5. `send` avoids repeating the last sticker sent in the same chat when alternatives exist, then calls `sock.sendMessage(jid, { sticker: buffer, mimetype: 'image/webp' }, { quoted })`.

The model only sees a count in the prompt and emits a token. This keeps sticker selection out of the model's token budget and works without function calling.

## Presence

`SEND_PRESENCE` defaults to `true`. When false, no `sendPresenceUpdate` calls are made.

When true, `Agent.respond` sends `composing` before the provider call and `paused` in a `finally` block after the reply (or sticker) is sent. There is no artificial delay scaled to reply length. The value `recording` is never sent anywhere in the codebase.

## Burst batching and splitting

`Agent.handle` queues chat messages per chat for `BURST_WAIT_MS` (default 2500 ms) after the first message; every new message pushes the timer to at most `BURST_MAX_WAIT_MS` (default 8000 ms) after the first. When the window closes, `flushBatch` checks the rate limit once and calls `respond` with all queued items; their text and media notes are combined into a single user turn and one reply. Local commands and group messages that do not address the bot never enter the queue.

When `SPLIT_REPLIES=on` (default), `sendReply` uses `splitReply(text, SPLIT_MAX_CHARS)` (default 400) to break long replies into several short WhatsApp messages. Paragraphs and sentences are kept together when they fit; fenced code blocks stay in one piece unless longer than the limit. The first message quotes the original; the rest are sent as follow-ups.

## Error handling approach

- **Configuration errors** are collected, printed with a hint, and exit with code 1 before connecting to WhatsApp.
- **Fatal WhatsApp states** (`loggedOut`, `forbidden`, `connectionReplaced`, `badSession`, `multideviceMismatch`) stop reconnecting, log the exact remedy, and shut the process down with code 1 so a supervisor can restart it after you fix the session.
- **Transient disconnects** reconnect with exponential backoff (1.5s, 3s, 6s, 12s, capped at 30s).
- **Provider failures** send a short neutral apology (`I'm having trouble thinking right now...`) instead of leaking error details to the chat; details are logged.
- **Media failures** are turned into notes for the model, so it can ask the user to resend or type the message.
- **Unhandled errors** are logged; `uncaughtException` does not exit so a single bad message does not take the bot offline.

## How to extend

### Change the personality or rules

Set `AGENT_SYSTEM` in `.env` to replace the persona paragraph. The formatting, media, group and sticker rules are appended in `src/agent.js` (`BASE_RULES`, `MEDIA_RULES`, `GROUP_RULES`, `stickerRules`). Edit those constants to change behaviour globally.

### Add a command

In `Agent.runCommand` (`src/agent.js`), add a `case` before `default`:

```js
case 'hello': {
  await reply(`Hi! I am ${this.config.agent.name}.`)
  return true
}
```

Add it to `helpText()` too. Commands run for allowed senders before the group mention check and do not consume AI quota.

### Support a new message type

1. In `src/whatsapp.js`, add the content type to `HANDLED_TYPES`, parse its text/caption in `textOf`, and return its node from `extractMessage`.
2. In `Agent.buildUserTurn` (`src/agent.js`), handle the new node: download it, convert it to text/a data URL, or add a bracket note.
3. Add a test in `test/whatsapp.test.js` and `test/agent.test.js`.

For example, transcribing a video note would mean downloading the video's audio track (requires ffmpeg) and passing the audio buffer to `transcribeBuffer`.

### Switch to a different image or audio provider

- Chat: change `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`.
- Images and sticker tags: change `AI_VISION_MODEL` (and chat URL/key, or add separate vision variables by extending `config.js` and `Agent.chatCompletion`).
- Voice: set `AI_VOICE_BASE_URL`, `AI_VOICE_API_KEY`, `AI_VOICE_MODEL`, `AI_VOICE_FALLBACK_MODEL`. Any endpoint implementing OpenAI's multipart `/audio/transcriptions` works.

### Add function/tool calling

Not included by default to keep the provider surface small. If you need it:

1. Add `tools` and `tool_choice` to the request body in `Agent.chatCompletion`.
2. Read `choices[0].message.tool_calls` and run the handlers in `Agent.respond` (for example a `web_search` or `send_sticker` tool).
3. Append the assistant's tool call message and a `role: "tool"` result message, then call the model again.
4. Always validate tool arguments and add allowlists/timeouts for network tools.

The sticker token flow already covers the common "send a sticker" need without tools.

### Persist somewhere else

`HistoryStore` exposes `load()`, `get(chat)`, `append(chat, role, content)`, `reset(chat)`, `chatCount()`, `flush()` and `close()`. Implement the same methods with SQLite, Redis or Postgres and pass it to `new Agent(...)`; nothing else in the agent touches the filesystem for history.

### Add an admin HTTP endpoint

The health server lives in `src/index.js`. Add routes there, and protect anything sensitive with a secret in a header or query parameter. The existing `/status` only returns counts and booleans; keep it that way unless you add authentication.

## Tests

`npm test` runs `test/*.test.js` with Node's built-in test runner:

- `config.test.js` — number normalization, defaults, validation.
- `whatsapp.test.js` — message parsing, containers, mentions, quoted replies, LID identities, chunking.
- `agent.test.js` — DM/group routing, access modes, commands, stickers, voice transcript injection, vision-off notes, provider errors, rate limits, presence.
- `transcribe.test.js` — multipart request shape, fallback, caching, quoted notes, failure notes, disabled mode.
- `memory.test.js` — trimming, persistence, corrupt files.
- `stickers.test.js` — tag parsing, dedupe, pruning, selection, sending, background tagging.

No network or WhatsApp connection is used in tests. `scripts/demo.js` runs the real agent against a local fake provider for an end-to-end smoke test without credentials.

## Deliberate limitations

- No outgoing voice notes or TTS.
- No typing or recording indicators unless explicitly enabled; recording never.
- No web search or external tools built in.
- No broadcast/outreach/campaign features.
- No web UI.
- Videos and documents are not downloaded or parsed.
- One WhatsApp session per process; run multiple processes with separate `DATA_DIR`s for multiple numbers.
