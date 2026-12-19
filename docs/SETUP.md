# Setup guide

This guide takes you from an empty folder to a WhatsApp number that answers with an AI agent.

## 1. What you need

- **Node.js 20 or newer** and npm. Check with `node -v`.
- A **WhatsApp account** on a phone. You will link it as a companion device, like WhatsApp Web.
- An **API key** for an OpenAI-compatible provider. The free tiers of Groq and OpenRouter are enough to try it.
- A terminal that can stay open while the bot runs, or a server/volume for 24/7 use (see [DEPLOY.md](DEPLOY.md)).

> Tip: use a dedicated phone number for the bot if you can. The project uses the unofficial Baileys library; a personal number that gets flagged would be a bad day. Never use your only number for experiments.

## 2. Install

```bash
git clone https://github.com/Dreamucxe/connect-ai-agent-to-whatsapp.git
cd connect-ai-agent-to-whatsapp
npm install
cp .env.example .env
```

## 3. Get an API key and choose a provider

Pick one provider and put its URL, key and model in `.env`:

### Option A — Groq (fast, has a free tier)

1. Sign in at <https://console.groq.com> and create an API key.
2. Use:

```dotenv
AI_BASE_URL=https://api.groq.com/openai/v1
AI_API_KEY=gsk_your_key_here
AI_MODEL=llama-3.3-70b-versatile
```

Voice notes work with the same key (`whisper-large-v3-turbo`, falling back to `whisper-large-v3`). For images, set `AI_VISION_MODEL` to a vision-capable model available in your Groq console (model names change; look for a Llama 4 or similar multimodal model).

### Option B — OpenAI

```dotenv
AI_BASE_URL=https://api.openai.com/v1
AI_API_KEY=sk-your_key_here
AI_MODEL=gpt-4o-mini
AI_VOICE_MODEL=whisper-1
AI_VISION_MODEL=gpt-4o-mini
```

Voice notes use the same key and OpenAI's `/audio/transcriptions` endpoint. If `whisper-1` is not available to your key, set `AI_VOICE_FALLBACK_MODEL=whisper-1` or another transcription model.

### Option C — OpenRouter

```dotenv
AI_BASE_URL=https://openrouter.ai/api/v1
AI_API_KEY=sk-or-your_key_here
AI_MODEL=openai/gpt-4o-mini
```

OpenRouter does not serve audio transcriptions. To keep voice notes working, point them at another provider:

```dotenv
AI_VOICE_BASE_URL=https://api.groq.com/openai/v1
AI_VOICE_API_KEY=gsk_your_groq_key_here
AI_VOICE_MODEL=whisper-large-v3-turbo
AI_VOICE_FALLBACK_MODEL=whisper-large-v3
```

### Option D — Ollama or LM Studio (local models)

```dotenv
AI_BASE_URL=http://127.0.0.1:11434/v1
AI_API_KEY=ollama
AI_MODEL=llama3.1
AI_VISION=off
AI_VOICE=off
```

A local URL is accepted with any placeholder key (or none). Turn off vision and voice unless you have set those up locally. If you run the bot in Docker on Linux, `127.0.0.1` is the container, not your host; use `http://host.docker.internal:11434/v1` or the host's LAN IP.

## 4. Set your WhatsApp number

`OWNER_NUMBER` is the person allowed to chat with the bot when `AI_ACCESS=owner` (the default). Use **international digits only**, no `+`, no spaces:

```dotenv
OWNER_NUMBER=2348012345678
```

Not sure how WhatsApp sees your number? Use the country code, then the number without the leading zero. Example: a Nigerian local number `0801 234 5678` becomes `2348012345678`. If you prefer to write local numbers, set `DEFAULT_COUNTRY_CODE=234` and the bot converts leading-zero numbers for you.

For more people, switch to allowlist mode so the owner plus the listed numbers can chat:

```dotenv
AI_ACCESS=allowlist
OWNER_NUMBER=2348012345678
AI_ALLOWED_NUMBERS=2348099999999,2348077777777
```

The modes are: `owner` (only `OWNER_NUMBER`), `allowlist` (`OWNER_NUMBER` plus `AI_ALLOWED_NUMBERS`), and `all` (anyone who messages the bot).

## 5. Start and link WhatsApp

```bash
npm start
```

You should see a startup summary, then a QR code in the terminal:

```
Starting WhatsApp AI agent
  provider   https://api.groq.com/openai/v1 (model llama-3.3-70b-versatile)
  ...
Scan this QR code with WhatsApp -> Linked devices -> Link a device:
```

On the phone that owns the WhatsApp account:

1. Open **WhatsApp → Settings → Linked devices**.
2. Tap **Link a device**.
3. Scan the terminal QR code.

The terminal prints `[whatsapp] connected as 2348...` when it works. The session is saved in `data/auth/`, so the next `npm start` connects without asking for a QR again.

### Linking with a pairing code instead

If scanning a terminal QR is awkward (for example on a remote server), set:

```dotenv
PAIRING_NUMBER=2348012345678
```

Start the bot. Instead of a QR, it prints:

```
Pairing code for +2348012345678: ABCD-EFGH
```

On the phone: **Linked devices → Link with phone number**, then enter the code. Remove `PAIRING_NUMBER` from `.env` after linking so future runs behave normally. If a code expires, restart the process for a new one.

> Only run **one** instance per WhatsApp number. A second instance replaces the first and the logs show a fatal `connectionReplaced` (440).

## 6. First tests

From any phone number allowed by your access settings, send a direct message to the bot's WhatsApp number:

| Try this | Expected |
|---|---|
| `hi` | A short AI reply |
| `.ping` | `pong` (answered locally, no AI call) |
| `.help` | The command list |
| `.id` | Chat ID, sender ID and bot ID |
| A voice note saying "hello" | The bot answers the content of the note |
| A photo with "what is this?" | A description/answer if `AI_VISION_MODEL` supports images |
| A sticker | Saved automatically to the sticker library |
| `.sticker` | A sticker from the library |

If nothing comes back, check the terminal for `[ai]` lines and see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 7. Groups

1. Add the bot's WhatsApp account to a group.
2. In the group, mention it by picking `@<number>` from the mention list, or reply to one of its messages.
3. By default only mentioned/quoted messages get an answer (`AI_GROUP_MODE=mention`).

Useful group settings:

```dotenv
# Answer every message in every group the bot is in (can be noisy and costly)
AI_GROUP_MODE=all

# Only answer in these groups. Get the JID by sending .id in the group.
AI_GROUP_ALLOWLIST=120363000000000000@g.us,120363111111111111@g.us

# Disable group replies entirely
AI_GROUPS=off
```

The bot only sees messages that arrive while it is connected. It does not backfill old group history.

## 8. Voice notes

Voice notes work automatically when the provider (or `AI_VOICE_BASE_URL` / `AI_VOICE_API_KEY`) supports `POST /audio/transcriptions`:

```dotenv
AI_VOICE=on
AI_VOICE_MODEL=whisper-large-v3-turbo
AI_VOICE_FALLBACK_MODEL=whisper-large-v3
```

How it works:

1. The Ogg/Opus voice note is downloaded from WhatsApp (up to 24 MB).
2. It is posted as multipart form data to `{base}/audio/transcriptions`.
3. The transcript is given to the chat model inside a bracket note, so the agent answers as if it heard you.
4. If transcription fails, the agent is told that it could not hear the note and replies briefly asking you to type or resend it. Failures are not silently ignored.
5. Transcripts are cached in memory by message ID; quoted voice notes reuse the remembered media metadata.

The agent **never sends voice replies**. It answers in text only.

To disable voice transcription:

```dotenv
AI_VOICE=off
```

## 9. Images

Images are sent to the chat model as a base64 data URL, so the model must support image input:

```dotenv
AI_VISION=on
AI_VISION_MODEL=gpt-4o-mini
```

If `AI_VISION_MODEL` is not set, the main `AI_MODEL` is used. If your model cannot see images, the provider returns an error — set `AI_VISION=off` instead so the agent tells users that image understanding is off. Images are downloaded up to 8 MB.

Videos and documents are not downloaded. The agent receives a note explaining that it cannot open them and should ask for a photo or pasted text.

## 10. Stickers

Stickers are stored in `data/stickers/` as WebP files with an `index.json` that holds short tags.

- **Auto-save:** every incoming sticker in an allowed chat is saved (deduplicated by SHA-1). `STICKER_AUTOSAVE=off` disables this.
- **Tagging:** when `STICKER_TAGS=on`, the vision model produces 3–6 short tags per new sticker. If tagging fails, the sticker is still saved and can be picked randomly.
- **Sending:** when a sticker fits the conversation, the model is instructed to reply with exactly `[sticker]` or `[sticker: cute cat]`. The agent sends a matching sticker (or a random one) instead of the token.
- **Manual:** `.sticker [query]` sends one explicitly. Reply to a sticker with `.save` to store it. `.stickers` shows the count.
- **Limits:** the library keeps at most `STICKER_MAX` stickers (default 300), dropping the oldest.

To disable stickers:

```dotenv
STICKERS=off
```

## 11. Memory and data files

Everything the bot stores lives under `DATA_DIR` (default `./data`):

| Path | Contents |
|---|---|
| `data/auth/` | WhatsApp session credentials — sensitive, back it up privately |
| `data/history.json` | Per-chat conversation history, trimmed to `HISTORY_LIMIT` messages per chat |
| `data/stickers/` | WebP sticker files and `index.json` |

- `.reset` clears the current chat's history.
- `HISTORY_LIMIT` controls how many messages (user + assistant) are kept per chat (default 20).
- History is written atomically a moment after each reply.
- Delete `data/history.json` to forget every chat.

## 12. Typing, batching and reply length

Auto typing is on by default: the bot shows **"typing…"** (`composing`) while it prepares a reply and `paused` afterwards. It never sends `recording`. To keep chats completely quiet, set `SEND_PRESENCE=off`.

```dotenv
SEND_PRESENCE=on
BURST_WAIT_MS=2500    # wait for quick follow-up messages, answer once (0 off)
SPLIT_REPLIES=on      # split long replies into several short texts
SPLIT_MAX_CHARS=400
```

Burst batching holds each message for `BURST_WAIT_MS` (capped by `BURST_MAX_WAIT_MS`, default 8000) so several rapid messages are combined into one answer. Long replies are split into short messages on paragraph and sentence boundaries (keeping fenced code blocks together).

## 13. Stop, restart and back up

- Stop with `Ctrl+C`. The process shuts down the socket and flushes history and sticker metadata.
- Restart with `npm start`; the saved session in `data/auth/` reconnects automatically.
- **Back up `data/` privately.** `data/auth/` is equivalent to being logged in to the WhatsApp account. Anyone with it may be able to use that session.
- To log the bot out, use **WhatsApp → Linked devices** and remove the linked device, or delete `data/auth/`.

## 14. Next steps

- [ENV.md](ENV.md) — every environment variable and default
- [DEPLOY.md](DEPLOY.md) — run it 24/7 with persistent storage
- [ARCHITECTURE.md](ARCHITECTURE.md) — how the code fits together and how to extend it
- [SECURITY.md](SECURITY.md) — secrets, privacy and safe defaults
- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — common errors and fixes
