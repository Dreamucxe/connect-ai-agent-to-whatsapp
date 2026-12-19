# Environment variables

Copy `.env.example` to `.env` and edit it. The app loads `.env` with `dotenv`. Variables already set in the hosting platform's environment take precedence over `.env`, which is handy for secrets on Render, Railway or Fly.io.

**Booleans:** `off`, `false`, `no`, `0` and `disabled` mean off; any other non-empty value (for example `on`, `true`, `1`, `yes`) means on. Empty means the default.

**Lists:** comma, semicolon or whitespace separated.

**Phone numbers:** use international digits without `+` or spaces, e.g. `2348012345678`. With `DEFAULT_COUNTRY_CODE` set, a leading-zero local number such as `08012345678` is converted automatically.

---

## Core configuration

| Variable | Default | Description |
|---|---|---|
| `OWNER_NUMBER` | — | The owner's WhatsApp number(s). Required when `AI_ACCESS=owner`. Owners are always allowed, in every access mode. |
| `AI_API_KEY` | — | API key for the chat provider. Required unless `AI_BASE_URL` points to a local address. |
| `AI_BASE_URL` | `https://api.openai.com/v1` | Base URL of any OpenAI-compatible API. Trailing slashes are removed. |
| `AI_MODEL` | `gpt-4o-mini` | Chat model name sent to the provider. |
| `AI_ACCESS` | `owner` | Who may talk to the agent: `owner` (only owner numbers), `allowlist` (owner + `AI_ALLOWED_NUMBERS`), or `all` (anyone — costs you money for every reply). |
| `AI_ALLOWED_NUMBERS` | — | Extra allowed numbers, used when `AI_ACCESS=allowlist` (alongside `OWNER_NUMBER`). Ignored in `owner` and `all` modes. |
| `DEFAULT_COUNTRY_CODE` | — | Optional country code (e.g. `234`) used to convert leading-zero local numbers in `OWNER_NUMBER`, `AI_ALLOWED_NUMBERS` and `PAIRING_NUMBER`. |
| `AGENT_NAME` | `Nova` | Name used in the default system prompt and `.help` text. |
| `AGENT_SYSTEM` | built-in prompt | Replaces the persona paragraph of the system prompt. The built-in behaviour, formatting and media rules are still appended. |
| `PREFIX` | `.` | Prefix for local commands (`.help`, `.reset`, ...). Set another character if you prefer. |
| `DATA_DIR` | `./data` | Folder for `auth/`, `history.json`, `stickers/`, `session.tgz`. Relative paths resolve from the project root. |
| `PORT` | `3000` | Port for the HTTP server (`/health`, `/status`, `/connect`). Set `0` to disable it. Hosts like Render inject `PORT`. |

### Provider tuning

| Variable | Default | Description |
|---|---|---|
| `AI_VISION_MODEL` | `AI_MODEL` | Model used for image understanding and sticker tagging. Must accept `image_url` content. |
| `AI_MAX_TOKENS` | `800` | `max_tokens` sent with each chat request (32–8000). Raise it if long code answers get cut off. |
| `AI_TEMPERATURE` | `0.4` | Sampling temperature (0–2). Set to `none` or `off` to omit the field for models that reject it. |
| `AI_TIMEOUT_MS` | `60000` | Per-request timeout for chat completions (5000–180000 ms). |
| `AI_RATE_LIMIT` | `8` | Maximum AI replies per minute per chat (1–120). Excess messages are ignored with one short notice per minute. |

Requests are attempted up to three times (two retries) on `429`, `5xx` responses and network errors, honouring `Retry-After` capped at 8 seconds.

---

## Direct messages and groups

| Variable | Default | Description |
|---|---|---|
| `AI_DMS` | `on` | Answer direct messages. |
| `AI_GROUPS` | `on` | Answer in group chats. When off, group messages are ignored completely. |
| `AI_GROUP_MODE` | `mention` | `mention` answers only messages that mention the bot or quote/reply to one of its messages. `all` answers every message in every allowed group. |
| `AI_GROUP_ALLOWLIST` | — | Optional comma-separated group JIDs (`120363...@g.us`). When set, only these groups are answered. Send `.id` in a group to see its JID. |

Sticker auto-saving happens before the mention check, so stickers in allowed groups are saved even when the bot is not mentioned.

---

## Voice notes

| Variable | Default | Description |
|---|---|---|
| `AI_VOICE` | `on` | Turn incoming voice-note transcription on or off. The agent never sends voice replies. |
| `AI_VOICE_BASE_URL` | `AI_BASE_URL` | Base URL for the `/audio/transcriptions` endpoint. Use this to send voice notes to a different provider than chat (e.g. OpenRouter chat + Groq Whisper). |
| `AI_VOICE_API_KEY` | `AI_API_KEY` | Key for the transcription endpoint. |
| `AI_VOICE_MODEL` | `whisper-large-v3-turbo` | Primary transcription model. |
| `AI_VOICE_FALLBACK_MODEL` | `whisper-large-v3` | Second model tried if the primary fails or is cooling down. Set it to the same value as the primary to use only one model. |
| `AI_VOICE_TIMEOUT_MS` | `60000` | Timeout per transcription request. |

Transcription posts multipart form data with `model`, `response_format=json` and a `file` part. Audio over 24 MB is rejected before upload. Failed models are cooled down (5 minutes for network/5xx/429 errors, 30 minutes for auth/not-found errors) and the next model is tried.

---

## Vision

| Variable | Default | Description |
|---|---|---|
| `AI_VISION` | `on` | Send incoming images to the model as a data URL. Turn off if your model does not accept images; the agent then tells users that image understanding is off. |

Image downloads are capped at 8 MB. Images are attached only to the current turn; history keeps a short text note instead of the image bytes.

---

## Real pictures

The agent can fetch and send real existing pictures instead of only describing them. When the model wants a picture it includes a tag such as `[picture: lion]` or `[picture: https://example.com/page]` in its reply; the tag is removed, the picture is sent, and any remaining reply text is sent as usual. Vague references such as "a picture from this", "picture of this" or "get a picture of it" are resolved from the current message, quoted text/link, recent chat history or the assistant's previous explanation. The `.image [query]` command (`.picture` also works) fetches directly without calling the model.

Sources: Wikimedia Commons, Wikipedia (lead and article images), Openverse, and Open Graph / Twitter Card / JSON-LD / article images from a linked page. Every URL is checked to be public http(s) (localhost, private ranges and credentialed URLs are rejected, including after redirects), downloads are size/type limited, SVG is skipped, and images are converted to JPEG with sharp. The caption carries a short credit such as `Image: creator / Wikimedia Commons (CC BY-SA 4.0)` or `Source: example.com`.

| Variable | Default | Description |
|---|---|---|
| `AI_IMAGE_FETCH` | `on` | Enable real picture fetching and the picture prompt rule. Set `off` to disable the `[picture: ...]` tag and `.image` command. |
| `AI_IMAGE_FETCH_TIMEOUT_MS` | `12000` | Per-request timeout for image search, page download and image download (2000–30000 ms). |
| `AI_IMAGE_FETCH_MAX_BYTES` | `15728640` | Maximum downloaded image size in bytes (15 MB; 100000–26214400). |
| `AI_IMAGE_FETCH_MAX_SIDE` | `1600` | Maximum width or height of the sent JPEG in pixels (512–2400). Smaller images are not enlarged. |
| `AI_IMAGE_OPENVERSE_TOKEN` | — | Optional Openverse API token, sent as a Bearer token to avoid anonymous rate limits (429). |

`sharp` is already a dependency for stickers, so no extra system package is needed. Pictures are not generated and are never claimed as AI-generated.

---

## Stickers

| Variable | Default | Description |
|---|---|---|
| `STICKERS` | `on` | Enable the shared sticker library, auto-saving and `.sticker` commands. |
| `STICKER_AUTOSAVE` | `on` | Save every incoming sticker from an allowed chat. Deduplicated by content hash. |
| `STICKER_TAGS` | `on` | Ask `AI_VISION_MODEL` for 3–6 short tags when a sticker is saved. If tagging fails, the sticker is still saved and picked randomly. |
| `STICKER_MAX` | `300` | Maximum stickers in the library (10–5000). Oldest stickers are deleted first. |

The library lives in `data/stickers/`. `.sticker [query]` sends a matching sticker or a random one. Reply to a sticker with `.save` to add it manually. When the model wants a sticker it replies with exactly `[sticker]` or `[sticker: short description]`; the agent converts that into an actual sticker message.

---

## History

| Variable | Default | Description |
|---|---|---|
| `HISTORY_LIMIT` | `20` | Messages kept per chat in `data/history.json` (2–100). Both user and assistant messages count. |

History contains the last `HISTORY_LIMIT` messages of addressed turns. `.reset` clears one chat. Delete `data/history.json` while stopped to clear all chats.

---

## WhatsApp connection

| Variable | Default | Description |
|---|---|---|
| `PAIRING_NUMBER` | — | The WhatsApp number to link when using an 8-character pairing code instead of a QR code. Remove it after linking. |
| `SEND_PRESENCE` | `on` | Auto typing: sends `composing` while the reply is being prepared and `paused` afterwards. `recording` is never sent. Set `off` to send no presence at all. |
| `BURST_WAIT_MS` | `2500` | Burst batching: wait this long after a message for quick follow-ups in the same chat, then answer once with all of them combined (0–15000 ms). Set `0` to disable batching. |
| `BURST_MAX_WAIT_MS` | `8000` | Maximum time a burst window stays open while messages keep arriving (0–60000 ms). Must be at least `BURST_WAIT_MS`. |
| `SPLIT_REPLIES` | `on` | Split long replies into several short WhatsApp messages on paragraph, sentence and word boundaries. Set `off` to send one message per reply (chunked only past 3500 chars). |
| `SPLIT_MAX_CHARS` | `400` | Target maximum characters per split message (100–3500). Fenced code blocks stay together unless longer than this. |
| `CONNECT_PIN` | — | PIN for the `/connect` page. Leave empty to disable the page. Use a non-guessable PIN and HTTPS in production. |
| `PAIR_NUMBERS` | `OWNER_NUMBER` | Comma-separated numbers allowed to be paired from the Connect page. |
| `AUTO_PAIR` | `on` | Generate a fresh pairing code automatically when WhatsApp logs the device out (401). The code appears on `/connect` and in the logs. `off` disables it. |
| `SESSION_SNAPSHOT` | `on` | Save `data/session.tgz` only while connected and restore it on startup if `data/auth/` is missing. |
| `SESSION_SNAPSHOT_MS` | `900000` | Minimum interval between session snapshots while connected (60000–86400000 ms). |
| `SOCKET_WATCHDOG` | `on` | Replace a socket that stays down too long even if no close event arrived. |
| `SOCKET_DOWN_RESTART_MS` | `120000` | Watchdog threshold for a normal disconnect (15000–3600000 ms). |
| `CONFLICT_RESTART_MS` | `15000` | Watchdog threshold for a conflict (`440`) (5000–600000 ms). |

The session is stored in `data/auth/`. Confusing/conflicting closes (`440`, or a 401 whose message says "conflict") are treated as retryable and reconnect with backoff (up to 30 seconds); the watchdog forces a fresh socket if one stays down longer. A real logout (`401`) stops reconnecting and, with `AUTO_PAIR=on`, creates a new pairing code for the saved number (last linked credentials, then `PAIRING_NUMBER`, then the first allowed number). Other fatal disconnects (bad session, forbidden, multi-device mismatch) stop the process and log what to do.

`GET /status` exposes the connection state, pairing status (without code or phone), snapshot status and the original counters. The pairing code, phone number and account are only returned from the authenticated `GET /connect/api/status` route.

---

## Example `.env`

```dotenv
# Identity and access
OWNER_NUMBER=2348012345678
AI_ACCESS=owner

# Provider
AI_BASE_URL=https://api.groq.com/openai/v1
AI_API_KEY=gsk_replace_me
AI_MODEL=llama-3.3-70b-versatile

# Voice notes with the same provider
AI_VOICE=on
AI_VOICE_MODEL=whisper-large-v3-turbo
AI_VOICE_FALLBACK_MODEL=whisper-large-v3

# Optional extras
AI_GROUPS=on
AI_GROUP_MODE=mention
STICKERS=on
AGENT_NAME=Nova
HISTORY_LIMIT=20
SEND_PRESENCE=on
BURST_WAIT_MS=2500
SPLIT_REPLIES=on
DATA_DIR=./data
PORT=3000
```
