# Connect an AI Agent to WhatsApp

A small, self-hosted bridge that connects **any OpenAI-compatible AI model** to a WhatsApp account you control. It answers direct messages, understands voice notes and images, sends real existing pictures from the web or a link when asked, remembers each chat, keeps a shared sticker library, and works in group chats when someone tags or replies to it.

No vendor lock-in, no database: one Node.js process, a `.env` file, a folder for its data, and an optional PIN-protected Connect page for pairing without the terminal.

> **Use a dedicated WhatsApp number if you can.** This project uses Baileys, an unofficial WhatsApp Web client. Automated use can get a number banned, and WhatsApp's Terms of Service do not formally support unofficial clients. See [Security](docs/SECURITY.md).

---

## Features

| | |
|---|---|
| **Any OpenAI-compatible provider** | OpenAI, Groq, OpenRouter, Together, Fireworks, Ollama, LM Studio, vLLM or your own gateway. Change `AI_BASE_URL` and `AI_MODEL`. |
| **Voice notes → text** | Incoming voice notes are transcribed through an OpenAI-compatible `/audio/transcriptions` endpoint (e.g. Groq Whisper or OpenAI Whisper), with a fallback model and caching. The agent replies in text or with a real picture on request, never with a voice note. |
| **Images** | Photos are sent to a vision-capable model for understanding. |
| **Real pictures** | When asked for a picture, photo or diagram, the agent fetches a real existing image from Wikimedia Commons, Wikipedia, Openverse or a linked page, resizes it with sharp and sends it with a short source credit (`AI_IMAGE_FETCH`). |
| **Persistent memory** | Per-chat conversation history is stored in `data/history.json`, with a configurable message limit and a `.reset` command. |
| **Shared sticker library** | Incoming stickers are saved automatically, tagged by a vision model, and can be sent by the agent or with `.sticker [query]`. |
| **Groups** | Replies when mentioned or quoted (default), or to every message with `AI_GROUP_MODE=all`. Optional group allowlist. |
| **Access control** | `owner`, `allowlist` or `all` access modes, plus per-chat rate limiting. |
| **Auto typing** | Shows "typing…" (`composing`, then `paused`) while a reply is being written. `recording` is never sent; `SEND_PRESENCE=off` keeps the chat quiet. |
| **Burst batching** | Waits a couple of seconds for rapid-fire messages, then answers all of them in one reply (`BURST_WAIT_MS`, `BURST_MAX_WAIT_MS`). |
| **Short texts** | Long replies are split into several short WhatsApp messages on paragraph/sentence boundaries (`SPLIT_REPLIES`, `SPLIT_MAX_CHARS`). |
| **Connect page** | Optional PIN-protected `/connect` page shows live connection state, generates pairing codes and reconnects — no terminal or log access needed. |
| **Auto-pair on logout** | When WhatsApp logs the device out, a fresh pairing code for the saved number is created automatically and shown on the Connect page. |
| **Reliable reconnects** | One socket per process, stale-event guards, conflict (`440`) retry handling, a socket watchdog and graceful shutdown. |
| **Session snapshots** | `data/session.tgz` is saved only while connected and validated before restoring, so a restart does not lose a working session. |
| **Deploy anywhere** | Long-running Node process with a tiny health server (`/health`, `/status`). Dockerfile and Render Blueprint included. |

## Quick start

**Requirements:** Node.js 20 or newer, npm, a phone with WhatsApp, and an API key from an OpenAI-compatible provider.

```bash
git clone https://github.com/Dreamucxe/connect-ai-agent-to-whatsapp.git
cd connect-ai-agent-to-whatsapp

npm install
cp .env.example .env
```

Edit `.env` with your number and provider:

```dotenv
OWNER_NUMBER=2348012345678          # your WhatsApp number, international digits
AI_BASE_URL=https://api.groq.com/openai/v1
AI_API_KEY=your-key-here
AI_MODEL=llama-3.3-70b-versatile
AI_ACCESS=owner
```

Start it and scan the QR code with **WhatsApp → Linked devices → Link a device**:

```bash
npm start
```

Then message the WhatsApp number from your own phone:

- Say `hi`
- Send a voice note
- Send a photo
- Ask for a picture, e.g. `get me a picture of a lion` or reply `I want a picture from this` to a link
- Send `.help`, `.ping` or `.id`
- In a group, tag the bot (`@number`) or reply to one of its messages

The full walkthrough is in **[docs/SETUP.md](docs/SETUP.md)**.

### Pairing code instead of QR

Put `PAIRING_NUMBER=2348012345678` (the WhatsApp number to link) in `.env`, run `npm start`, and read the 8-character code in the terminal. On the phone choose **Linked devices → Link with phone number** and enter it. Remove `PAIRING_NUMBER` once linked.

### Connect page (recommended for servers)

Set `CONNECT_PIN` to any secret PIN you choose and open `https://YOUR-SERVICE/connect`:

```dotenv
CONNECT_PIN=4821
```

The page shows live connection state (connected, logged out, conflict, last close), lets you generate a pairing code for the saved or another allowed number, and has a Reconnect button. If WhatsApp logs the device out, a fresh code is generated automatically and shown on the page. `PAIR_NUMBERS` limits which numbers may be paired (defaults to `OWNER_NUMBER`); `AUTO_PAIR=off` disables automatic codes.

The PIN is exchanged for a signed `HttpOnly` cookie and every action is CSRF-protected. Keep the page behind HTTPS (Render and Railway provide it).

## Supported providers

Any endpoint implementing `POST {AI_BASE_URL}/chat/completions` works.

| Provider | `AI_BASE_URL` | Example `AI_MODEL` | Voice notes | Images |
|---|---|---|---|---|
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` | Same key (`whisper-1` / `whisper-large-v3-turbo`) | Yes |
| Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` | Same key (`whisper-large-v3-turbo`) | With a vision model |
| OpenRouter | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini` | Set `AI_VOICE_BASE_URL`/`AI_VOICE_API_KEY` to another provider | With a vision model |
| Together | `https://api.together.xyz/v1` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | Set voice vars separately | With a vision model |
| Ollama (local) | `http://localhost:11434/v1` | `llama3.1` | Usually `AI_VOICE=off` | With a vision model, else `AI_VISION=off` |
| LM Studio (local) | `http://localhost:1234/v1` | your loaded model | `AI_VOICE=off` unless configured | With a vision model |

Speech-to-text and vision use separate optional settings, so you can mix providers: for example, chat through OpenRouter while voice notes go to Groq Whisper. See **[docs/ENV.md](docs/ENV.md)**.

## Chat commands

Default prefix is `.` (change with `PREFIX`).

| Command | What it does |
|---|---|
| `.help` | List commands |
| `.reset` | Forget this chat's conversation history |
| `.ping` | Check that the agent is awake |
| `.id` | Show chat ID, your sender ID and the bot's ID (useful for allowlists) |
| `.sticker [query]` | Send a sticker from the shared library, optionally matching a description |
| `.image [query]` | Fetch and send a real picture from the web, or reply to a message/link with `.image` to use it as the topic (`.picture` also works) |
| `.save` | Reply to a sticker to save it into the shared library |
| `.stickers` | Show how many stickers are saved |

Unknown commands are passed to the AI as ordinary text.

## How it works

```
WhatsApp ──▶ Baileys socket ──▶ src/agent.js ──▶ provider /chat/completions
   ▲              │                    │
   │              ├─ voice note ──▶ src/transcribe.js ──▶ /audio/transcriptions
   │              └─ image ──────▶ data URL inside the chat request
   │
   └──── text reply ◀── src/whatsapp.js (chunked sendText)
                             │
                             ├─ data/history.json        per-chat history
                             └─ data/stickers/           WebP files + index.json
```

Every message passes through a short pipeline: deduplicate → normalize → access check → auto-save stickers → local commands → group addressing → burst batching → rate limit → transcribe/vision → build prompt + history → call provider (with retries) → send reply (split into short texts, a sticker, or a real fetched picture) → save history. While the reply is being prepared the bot shows a typing indicator.

Read **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for module-by-module details and how to extend it.

## Project layout

```
.
├── src/
│   ├── index.js        entry point: config check, health server, socket and shutdown
│   ├── config.js       environment parsing and validation
│   ├── whatsapp.js     Baileys socket, QR/pairing, reconnects, normalization, sending
│   ├── connectionState.js  connection lifecycle and diagnostics
│   ├── pairing.js      runtime pairing codes and auto-pair on logout
│   ├── connectPage.js  PIN-protected /connect page and JSON API
│   ├── sessionSnapshot.js  validated session snapshots (data/session.tgz)
│   ├── agent.js        prompts, provider calls, commands, rate limits, history
│   ├── imageFetch.js   real picture search, link extraction, safe download and resize
│   ├── transcribe.js   voice-note speech-to-text with fallback and caching
│   ├── memory.js       JSON conversation history
│   └── stickers.js     shared sticker library and vision tagging
├── test/               unit tests (mocked provider and temp directories)
├── docs/
│   ├── SETUP.md        step-by-step setup, linking and first tests
│   ├── ENV.md          every environment variable
│   ├── DEPLOY.md       Render, Railway, Fly.io, Docker, VPS
│   ├── ARCHITECTURE.md how it works and how to extend it
│   ├── SECURITY.md     secrets, privacy, access control and account safety
│   └── TROUBLESHOOTING.md common problems and fixes
├── scripts/            demo script for a local mocked provider
├── .env.example
├── Dockerfile
├── render.yaml
└── package.json
```

## Testing

```bash
npm test
```

The test suite runs fully offline: provider calls are mocked, WhatsApp media downloads are stubbed, and history/stickers use temporary directories. It covers configuration validation, message parsing, group addressing, provider error handling, voice-note fallback, real picture search and sending, sticker selection, history persistence, auto typing, burst batching, short-text splitting, connection state, session snapshots, pairing validation and the Connect page (PIN, cookie, CSRF).

You can also try the agent without WhatsApp or an API key:

```bash
node scripts/demo.js
```

This sends a few fake messages through the real agent code against a tiny local HTTP server that pretends to be an OpenAI-compatible provider.

## Deploying

The process needs a **persistent disk** for `data/` (WhatsApp session, history, stickers) and exactly **one running instance** per WhatsApp number. See **[docs/DEPLOY.md](docs/DEPLOY.md)** for:

- Render (Blueprint included in `render.yaml`)
- Railway (volume at `/app/data`)
- Fly.io (volume + `fly secrets`)
- Docker on any VPS
- PM2 on a VPS

## Security and privacy

- `data/auth/` contains the WhatsApp session credentials. Treat it like a password: never commit or share it. `data/session.tgz` is a snapshot of the same credentials.
- Set `CONNECT_PIN` before exposing the `/connect` page. Without it the page is disabled; with it, use HTTPS and a non-guessable PIN. Failed PIN attempts are rate limited.
- `.env` holds API keys. Never commit it. If a key leaks, rotate it.
- `.gitignore` excludes `.env`, `data/`, `node_modules/` and session archives. Check `git status` before pushing.
- Messages are processed locally and then sent to your chosen AI provider. End-to-end encryption ends at this bridge.
- Keep `AI_ACCESS=owner` (the default) or use `AI_ACCESS=allowlist` with the numbers you trust. `AI_ACCESS=all` lets anyone who messages the number spend your API credit.
- No typing or recording indicators are sent by default.

Full details, including prompt-injection notes and WhatsApp account-safety guidance, are in **[docs/SECURITY.md](docs/SECURITY.md)**.

## Contributors

Built by **me** ([@Dreamucxe](https://github.com/Dreamucxe)) and **you** (my AI pair programmer, OpenCode). See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, style and the PR checklist.

## License

[MIT](LICENSE)
