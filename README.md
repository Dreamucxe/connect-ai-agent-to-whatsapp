# Connect an AI Agent to WhatsApp

A small, self-hosted bridge that connects **any OpenAI-compatible AI model** to a WhatsApp account you control. It answers direct messages, understands voice notes and images, remembers each chat, keeps a shared sticker library, and works in group chats when someone tags or replies to it.

No vendor lock-in, no database, no web dashboard to maintain: one Node.js process, a `.env` file, and a folder for its data.

> **Use a dedicated WhatsApp number if you can.** This project uses Baileys, an unofficial WhatsApp Web client. Automated use can get a number banned, and WhatsApp's Terms of Service do not formally support unofficial clients. See [Security](docs/SECURITY.md).

---

## Features

| | |
|---|---|
| **Any OpenAI-compatible provider** | OpenAI, Groq, OpenRouter, Together, Fireworks, Ollama, LM Studio, vLLM or your own gateway. Change `AI_BASE_URL` and `AI_MODEL`. |
| **Voice notes → text** | Incoming voice notes are transcribed through an OpenAI-compatible `/audio/transcriptions` endpoint (e.g. Groq Whisper or OpenAI Whisper), with a fallback model and caching. The agent replies in text only, never with a voice note. |
| **Images** | Photos are sent to a vision-capable model for understanding. |
| **Persistent memory** | Per-chat conversation history is stored in `data/history.json`, with a configurable message limit and a `.reset` command. |
| **Shared sticker library** | Incoming stickers are saved automatically, tagged by a vision model, and can be sent by the agent or with `.sticker [query]`. |
| **Groups** | Replies when mentioned or quoted (default), or to every message with `AI_GROUP_MODE=all`. Optional group allowlist. |
| **Access control** | `owner`, `allowlist` or `all` access modes, plus per-chat rate limiting. |
| **Quiet by default** | No typing or recording indicators are sent. `SEND_PRESENCE=on` enables only `composing` / `paused`. |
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
- Send `.help`, `.ping` or `.id`
- In a group, tag the bot (`@number`) or reply to one of its messages

The full walkthrough is in **[docs/SETUP.md](docs/SETUP.md)**.

### Pairing code instead of QR

Put `PAIRING_NUMBER=2348012345678` (the WhatsApp number to link) in `.env`, run `npm start`, and read the 8-character code in the terminal. On the phone choose **Linked devices → Link with phone number** and enter it. Remove `PAIRING_NUMBER` once linked.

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

Every message passes through a short pipeline: deduplicate → normalize → access check → auto-save stickers → local commands → group addressing → rate limit → transcribe/vision → build prompt + history → call provider (with retries) → send reply (or a sticker) → save history.

Read **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for module-by-module details and how to extend it.

## Project layout

```
.
├── src/
│   ├── index.js        entry point: config check, health server, socket and shutdown
│   ├── config.js       environment parsing and validation
│   ├── whatsapp.js     Baileys socket, QR/pairing, message normalization, sending
│   ├── agent.js        prompts, provider calls, commands, rate limits, history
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

The test suite runs fully offline: provider calls are mocked, WhatsApp media downloads are stubbed, and history/stickers use temporary directories. It covers configuration validation, message parsing, group addressing, provider error handling, voice-note fallback, sticker selection and history persistence.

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

- `data/auth/` contains the WhatsApp session credentials. Treat it like a password: never commit or share it.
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
