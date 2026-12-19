# Troubleshooting

Start by reading the terminal output. Each subsystem logs with a prefix: `[whatsapp]`, `[ai]`, `[voice]`, `[stickers]`, `[history]`. Set `AI_ACCESS=owner` and test from the owner's number while debugging.

## Startup and configuration

### `Configuration error: ... AI_API_KEY is missing`

Copy `.env.example` to `.env` and fill in the key, or set the variables in your hosting dashboard. Check the file is actually named `.env` (not `.env.txt` or `env`) and is in the project root. `dotenv` does not override variables already set by the platform, so remove conflicting dashboard variables if you are switching providers.

### `Configuration error: ... OWNER_NUMBER is missing`

Set `OWNER_NUMBER` to your number in international digits. Leading zero local numbers only work with `DEFAULT_COUNTRY_CODE` set. Confirm with `.id` once the bot is running.

### Local provider rejects requests

`AI_BASE_URL=http://127.0.0.1:11434/v1` works without an API key. Inside Docker, `127.0.0.1` refers to the container; use `http://host.docker.internal:11434/v1` (with `--add-host=host.docker.internal:host-gateway` on Linux) or the host's LAN IP.

### `EADDRINUSE` on port 3000

Another process is using the port. Set another `PORT` or `PORT=0` to disable the health server.

---

## WhatsApp connection

### The QR code does not appear

- Make sure a "Scan this QR code..." line is printed. On a remote host, open the logs of the deployed service.
- If the logs show `[whatsapp] connected as ...`, the session in `data/auth/` is already linked and no QR is needed.
- If `PAIRING_NUMBER` is set, no QR is printed on purpose; a pairing code is printed instead.
- If the terminal is too narrow, parts of the ASCII QR can look garbled. Widen the terminal or use the pairing code.
- QR codes expire quickly. If the login times out, the bot prints a new QR on the next attempt; wait a few seconds.

### Pairing code does not work

- `PAIRING_NUMBER` must be the phone number being linked, international digits without `+`.
- On the phone choose **Linked devices → Link with phone number**, not "Link a device".
- Codes expire. Restart the process for a new one.
- If the socket is already registered, no code is issued; delete `PAIRING_NUMBER` from `.env` and restart.
- Once linked, remove `PAIRING_NUMBER` so future restarts behave normally.

### `[whatsapp] this WhatsApp session was logged out. Pair again from the Connect page or with PAIRING_NUMBER.` (401)

The linked device was removed or the session was invalidated. With `AUTO_PAIR` on (default), a fresh pairing code for the saved number is generated automatically and shown on `/connect` (when `CONNECT_PIN` is set) and in the logs. Otherwise set `PAIRING_NUMBER`, restart, or delete `data/auth/` and start again. Enter the code on the phone under **Linked devices → Link with phone number**. Check the phone's linked devices list for unexpected removals.

### `[whatsapp] Another session replaced this connection` (440)

More than one copy of the bot is running with the same WhatsApp number, or another process is using a copy of the same `data/auth/`. Stop all instances and keep exactly one. If another linked device (like a stale duplicate deployment) exists, remove it on the phone.

### `badSession` (500) or `multideviceMismatch` (411)

The stored session is incomplete or from an incompatible version. Delete `data/auth/` and pair again. Make sure you did not copy `data/auth/` while the bot was running.

### `forbidden` (403)

WhatsApp rejected the connection. The number may be restricted or the protocol version may be outdated. Update dependencies (`npm install @whiskeysockets/baileys@latest`), or try a different number. Repeated forced retries can make account restrictions worse — stop and investigate.

### Frequent `connection closed` / reconnect loop

Transient closes are normal and reconnect automatically with backoff. If it never opens:

- Check the network/DNS and whether the host blocks WebSockets.
- Check the clock on the server; large clock skew breaks WhatsApp handshakes.
- If the logs mention `Bad MAC`, `Decryption error` or corrupt session, delete `data/auth/` and pair again.
- Make sure the process is not being suspended by the platform (free tiers sleeping) or restarted every minute.

### Session lost after every deploy

The platform has no persistent disk mounted over `data/`. See [DEPLOY.md](DEPLOY.md): add a persistent volume/disk and point `DATA_DIR` at it. On Render's free plan, persistent disks are not available.

### `[whatsapp] message handler failed: ...`

A message was received but the agent threw unexpectedly. The full error is in the logs; most are telemetry or media failures. If it repeats with one chat, try `.reset` in that chat and check the message type. Report a bug with the log line (remove phone numbers).

---

## The bot does not reply

Check in this order:

1. **Is it connected?** `[whatsapp] connected as ...` in logs, or `/status` shows `connected: true`.
2. **Sender allowed?** With `AI_ACCESS=owner`, only `OWNER_NUMBER` gets replies. In `allowlist` mode, the number must be in `AI_ALLOWED_NUMBERS`. Send `.id` from the phone to see how the bot identifies you. Local numbers without `DEFAULT_COUNTRY_CODE` will not match.
3. **Group message?** By default it must mention the bot (`@number` from the picker), reply to a bot message, or contain `@<bot number>`. `.id` shows the group JID for `AI_GROUP_ALLOWLIST`. Check `AI_GROUPS=on` and `AI_GROUP_MODE`.
4. **DM enabled?** `AI_DMS=on`.
5. **Rate limited?** After `AI_RATE_LIMIT` turns in a minute, messages are ignored with one "Slow down a little" notice.
6. **Duplicate ID?** A message is processed once per message ID; replaying the same event is ignored.
7. **Provider failing?** Look for `[ai] failed: provider error 401`, `429`, `model not found`, `provider unreachable`. The bot should send "I'm having trouble thinking right now..." if the model call fails.

Test the pipeline without WhatsApp using `node scripts/demo.js`.

---

## Provider errors

### `provider error 401` / `403`

Wrong, expired or missing API key. Create a new key, update `AI_API_KEY` (and `AI_VOICE_API_KEY` if set), restart. Confirm the key belongs to the provider in `AI_BASE_URL`.

### `provider error 404` or "model not found"

`AI_MODEL` is not a valid model ID for that provider, or `AI_BASE_URL` is missing `/v1`. Model names are case-sensitive on some providers. OpenRouter model names usually include a vendor prefix like `openai/gpt-4o-mini`.

### `provider error 429` or "rate limit"

The provider's quota is exhausted. The bot retries twice with backoff, then replies with the apology. Check provider usage/billing, lower traffic, or switch models. Free tiers often have per-minute and per-day limits. Keep `AI_RATE_LIMIT` sensible.

### `provider unreachable` / timeouts

- `ENOTFOUND` or `ECONNREFUSED`: wrong `AI_BASE_URL`, no internet from the host, or local model server not running.
- Timeouts: raise `AI_TIMEOUT_MS` for slow local models, or use a faster/smaller model.

### Images fail with a 400 error

`AI_MODEL` or `AI_VISION_MODEL` does not accept image input, or the image is too large for the provider. Use a vision-capable model or set `AI_VISION=off`. Images over 8 MB are not downloaded.

### Replies are cut off

Raise `AI_MAX_TOKENS` (default 800). Note that "cut off" can also be the model reaching its own output limit. Some newer OpenAI models reject `max_tokens` and require different parameters; if you see a 400 mentioning `max_tokens`, try another model or adjust `Agent.chatCompletion`.

### Model rejects `temperature`

Set `AI_TEMPERATURE=none` so the field is omitted.

---

## Voice notes

### The bot says it could not hear the note

Look for `[voice]` lines:

- `401` / `403`: `AI_VOICE_API_KEY` (or `AI_API_KEY`) lacks transcription access.
- `404`: transcription model or endpoint missing. If your chat provider is OpenRouter, it does not serve `/audio/transcriptions` — set `AI_VOICE_BASE_URL` and `AI_VOICE_API_KEY` to Groq or OpenAI.
- `429` / `5xx`: provider busy; the fallback model is tried. Both are then cooled down for 5 minutes and skipped, so every note fails until the cooldown ends. Wait or switch providers.
- `Transcription API ...` with a model name: confirm `AI_VOICE_MODEL` and `AI_VOICE_FALLBACK_MODEL` exist in that provider's console.
- Very long notes over 24 MB are rejected.

### Voice notes are ignored entirely / no transcript in the prompt

- `AI_VOICE=off`.
- The note is a sound sticker, which is handled by the sticker system instead of transcription.
- The chat sender is not allowed — no model call happens at all.

### Voice notes work but the model claims it cannot hear audio

Check the log request or the system prompt: transcripts are injected as `[The user sent a voice note; a speech-to-text model heard: "..."]`. If you set a very aggressive `AGENT_SYSTEM`, the built-in media rules are still appended. If the issue persists with a specific provider, that model may be ignoring bracketed context; try another model.

---

## Stickers

### `.sticker` says no stickers are saved

Stickers are saved only from allowed chats. Send a sticker from the owner's DM (or reply to one with `.save`). Check `STICKERS=on`, `STICKER_AUTOSAVE=on`, and `[stickers]` log lines. Look inside `data/stickers/` for `.webp` files and `index.json`.

### The bot does not send stickers on its own

The model must reply with exactly `[sticker]` or `[sticker: short description]`. Smaller or weaker models sometimes ignore the token instruction. Workarounds:

- Use a stronger instruction-following model.
- Ask explicitly: "send me a sticker".
- Use `.sticker [query]` directly.
- Check that the system prompt reports a non-zero sticker count (it only includes sticker rules when at least one sticker exists).

### Tags are missing or wrong

Tagging uses `AI_VISION_MODEL` (defaults to `AI_MODEL`) and requires vision support. Failures are logged as `[stickers] tagging <id> skipped: ...` and the sticker is still saved. Without tags, selection is random. Set `STICKER_TAGS=off` to skip tagging calls entirely and save tokens.

### Sending a sticker fails

Look for `[stickers] could not send ...` in logs. Common causes: the stored WebP file is corrupt or too large (max 4 MB on save), or WhatsApp rejected the media. Delete `data/stickers/` to rebuild the library from new stickers.

---

## Memory and commands

### `.reset` does not make the bot forget something

`.reset` clears the stored conversation for that chat. It cannot change the provider's own logs, and it does not clear the model's context if a message was already in flight. The next message starts with an empty history. Check `data/history.json` after the debounce (about 300 ms) if you want to verify.

### History grows too fast or uses too much context

Lower `HISTORY_LIMIT` (default 20 messages per chat). Long messages are capped at 4000 characters each. Delete `data/history.json` to clear every chat while stopped.

### Commands do nothing

- Check `PREFIX` in `.env` matches what you typed (default `.`).
- Commands are case-insensitive: `.PING` works.
- Commands are only processed from allowed senders.
- An unknown command like `.foo` is sent to the AI instead of returning an error.

---

## Hosting issues

### Process exits immediately after starting

Read the first lines of output: configuration errors exit with code 1 and a list of missing values. Fatal WhatsApp errors also stop the process with a message.

### Deploy restarts and asks for QR again

No persistent storage over `data/`, or `DATA_DIR` points somewhere outside the mounted volume. On Docker, mount a host folder at `/app/data` and leave `DATA_DIR` unset (defaults to `/app/data` inside the image). On Render, attach a disk and set `DATA_DIR` to the disk mount path.

### `sharp` install errors

Sticker tagging uses `sharp`. On supported platforms it installs prebuilt binaries. If `npm install` skipped install scripts, run `npm rebuild sharp` or install build tools. If sharp is unavailable, the bot still works: sticker tagging is disabled with a log line (`sharp unavailable`) and stickers remain usable without tags.

### Node version errors

Use Node.js 20 or newer (Node 22 is a good choice). Check `node -v` and, on hosts that let you choose, set `NODE_VERSION=22`. Old Node versions lack built-in `fetch`, `FormData`, `Blob` and `AbortSignal.timeout`.

### Container has no QR output

Open the container logs (`docker logs -f ...`, `fly logs`, Render/Railway logs). The QR is printed there. On very narrow log views, use the pairing code method.

### `/status` returns `connected: false`

The HTTP server is up but WhatsApp is not connected yet or is reconnecting. Check `[whatsapp]` logs. `stopped: true` means a fatal error (logged out, replaced, bad session) stopped the bot; follow the log instruction and restart.

---

## Still stuck?

1. Run `npm test` to confirm the code itself is healthy.
2. Run `node scripts/demo.js` to confirm the agent pipeline works without WhatsApp or a provider.
3. Re-read the exact log line; the prefixes point to the right guide section.
4. When asking for help, remove phone numbers, `.env` values, session files and message content from logs/screenshots first.
