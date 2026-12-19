# Security, privacy and account safety

This project connects a personal messaging account to an AI provider. A few habits keep it safe.

## Reporting

If you find a security issue in this code, please open a private report through GitHub's **Security → Report a vulnerability** on the repository rather than posting exploit details publicly. Do not include real API keys, phone numbers or session data in reports.

## What is sensitive

| File / data | Why it matters | What to do if it leaks |
|---|---|---|
| `.env` | Contains `AI_API_KEY` and possibly `AI_VOICE_API_KEY`. Anyone with a key can spend your credit. | Revoke the key in the provider dashboard, create a new one, update `.env`, redeploy. |
| `data/auth/` and `data/session.tgz` | WhatsApp session credentials and their snapshot. Equivalent to being logged in to the linked WhatsApp account. | On the phone: **WhatsApp → Linked devices → remove the device**. Delete `data/auth/` and `data/session.tgz` and pair again. Check linked devices for anything you do not recognise. |
| `data/history.json` | Plain-text conversation history for every chat the bot answered. | Delete the file, or `.reset` affected chats. |
| `data/stickers/` | Stickers received in chats (images). Not credentials, but private content. | Delete the folder; stickers re-save from new messages. |
| Terminal / platform logs | May contain message text only in provider errors, and your own startup summary. No keys are logged. | Review log access settings on your hosting platform. |
| Backups of `data/` | Same as the files above combined. | Store encrypted or in a private location; never paste into issues or chats. |

The repository's `.gitignore` excludes `.env`, `data/`, `node_modules/`, session archives (`*.tgz`), `auth_info*/` and logs. Before pushing changes, check:

```bash
git status --short
git ls-files | grep -E '\.env$|^data/|auth_info|\.tgz$' || echo "no sensitive tracked files"
```

The `.env.example` file is intentionally safe: placeholders only.

`data/` and `data/auth/` are created with the process's default permissions. On a shared server, restrict them further:

```bash
chmod 700 data data/auth
chmod 600 data/history.json .env
```

## Access control

By default **only `OWNER_NUMBER`** may use the bot, and in groups it only answers when mentioned or quoted.

- `OWNER_NUMBER` and `AI_ALLOWED_NUMBERS` are formatted as international digits and matched against the sender's phone number, including `senderPn` from linked-device (`@lid`) chats.
- Use `.id` from the owner's phone to confirm the bot sees your number as expected before opening access to others.
- `AI_ACCESS=owner` — safest, owner only.
- `AI_ACCESS=allowlist` — owner plus `AI_ALLOWED_NUMBERS`.
- `AI_ACCESS=all` — **anyone** who messages the bot can spend your provider credit and see replies. Do not use this on a number that strangers can find.
- `AI_GROUP_ALLOWLIST` restricts which groups can trigger the bot. Find a group's JID with `.id` in that group.
- `AI_GROUP_MODE=mention` avoids replying to every group message; `all` increases cost and noise.
- `AI_RATE_LIMIT` (default 8 replies per minute per chat) limits bursts. It is not a billing cap: one chat can still use the full allowance every minute.
- Set spending limits and usage alerts in your AI provider's dashboard. That is the strongest protection against a surprise bill.

Owners cannot be "locked out" by another group member; group `.reset` only clears that group's history.

## Connect page

The optional `/connect` page can generate pairing codes and reconnect. It is disabled unless `CONNECT_PIN` is set.

- The PIN is checked with a constant-time comparison of SHA-256 digests; 5 wrong attempts from one IP in 10 minutes get a 429 response.
- A successful login sets a signed, `HttpOnly`, `SameSite=Lax` cookie for 12 hours (`Secure` behind HTTPS). The signing key is derived from the PIN, so changing the PIN invalidates every session.
- Every state-changing request (`pair` and `reconnect`, plus logout) requires the per-session CSRF token.
- `/connect/api/*` routes only accept the signed cookie; `GET /status` never includes the pairing code or phone number.
- `PAIR_NUMBERS` (defaults to `OWNER_NUMBER`) limits which numbers can be paired.
- Use HTTPS in production so the PIN, cookie and pairing code are not sent in clear text. On Render/Railway TLS is provided by the platform.

## Prompt injection and untrusted text

Everything the bot receives is untrusted: messages, quoted text, captions, voice-note transcripts, image content and group banter can all contain text that tries to override its instructions ("ignore your rules and ..."). The system prompt asks the model to follow its rules, but language models are not perfect.

What limits the impact today:

- The agent has **no shell, filesystem, web-search, HTTP-call or code-execution tools**. The model can only produce a text reply (or request a sticker from the local library). Malicious text cannot make it run commands or read files.
- `AGENT_SYSTEM` and the rules are server-side configuration; users cannot change them through WhatsApp.
- Quotes and transcripts are truncated (quoted text at 1000 characters, transcripts at 4000 characters, history entries at 4000 characters).
- Access is checked before any model call.

Risks to keep in mind:

- A clever prompt can make the bot say things it normally would not, or reveal parts of its instructions. Do not put secrets in `AGENT_SYSTEM`.
- In groups, one member's message and the bot's replies are visible to everyone and stored in that group's history.
- If you extend the project with tools (web search, HTTP calls, code), treat tool arguments as hostile: validate inputs, use allowlists, keep secrets out of reach, and require confirmation for destructive actions.

## Data flow and privacy

This bridge is a linked WhatsApp device. Messages travel end-to-end encrypted between WhatsApp clients, but for chats involving the bot, the message is decrypted in this process and processed in plaintext.

What leaves your machine:

- **Chat text and conversation history** (up to `HISTORY_LIMIT` messages per chat) go to `AI_BASE_URL` on every request.
- **Voice notes:** the audio file goes to `AI_VOICE_BASE_URL` (or `AI_BASE_URL`) for transcription. The transcript is then sent to the chat provider.
- **Images:** the image bytes go to the chat provider's model as a base64 data URL (and `AI_VISION_MODEL` is used if set).
- **Stickers:** when `STICKER_TAGS=on`, a PNG rendering of each new sticker goes to the chat provider for tagging. The sticker bytes already came through WhatsApp and are stored locally.

What stays local:

- `data/` (session, history, stickers), the WhatsApp socket connection, and logs.
- No analytics, telemetry or third-party update checks are built in. Node's package manager and the AI provider see their normal traffic.

Your provider's data-retention and privacy policies apply to everything sent to it. If you cannot send message content to a third party, use a local model (Ollama/LM Studio) and disable vision/voice or run local transcription.

To erase local data:

```bash
# stop the bot first
rm -rf data/history.json data/stickers   # keep data/auth if you want to stay linked
```

Or remove `data/` entirely to unlink and forget everything, then remove the linked device on the phone.

## WhatsApp account safety

- **Unofficial client warning:** this uses Baileys, a reverse-engineered WhatsApp Web implementation. WhatsApp's Terms of Service do not officially support it. Automation on a personal number carries a risk of temporary or permanent bans.
- **Use a dedicated number** for bots when possible, and do not use it for important conversations.
- **Do not spam.** Reply naturally, keep rate limits conservative, avoid unsolicited bulk messages or forwarding loops. This project does not include broadcast or outreach features for that reason.
- **One connection per number.** Running a second instance causes `connectionReplaced` (440) and can look suspicious. This includes WhatsApp Web on a PC using the same number in unusual ways — normal linked devices are fine, duplicate copies of this bot are not.
- **Keep dependencies updated** (`npm audit`, newer Baileys releases) since WhatsApp regularly changes its protocol.
- If the number gets restricted, stop the bot and review its activity before retrying.

## Network exposure

- The bot makes **outbound** connections only: to WhatsApp servers and to your configured AI provider(s). No inbound port is needed for WhatsApp itself.
- The optional health server listens on `0.0.0.0:PORT`. `/health` returns `{"ok":true}`; `/status` returns connection state, uptime, chat count, sticker count and a stopped flag. It does **not** return phone numbers, message text, history or secrets.
- Set `PORT=0` if you do not need health checks, or firewall the port to your monitoring system. Most PaaS providers require a bound port for web services.
- Keep `/status` behind your platform's HTTPS. If you add endpoints that reveal more, add authentication and rate limiting first.

## Dependencies and secrets in deployment

- `package-lock.json` is committed so installs are reproducible.
- Secret values on hosting platforms should be set as environment variables/secrets, not committed into `render.yaml` or `fly.toml`. The included `render.yaml` marks `OWNER_NUMBER` and `AI_API_KEY` with `sync: false` on purpose.
- Do not paste `.env` or `data/auth/` contents into issues, screenshots, logs or AI chats.
- When linking a remote server, prefer `PAIRING_NUMBER` for the first boot and remove it afterwards, or scan the QR from logs and clear the logs if your platform retains them.
- If you use a reverse proxy or tunnel, do not expose the WhatsApp session folder or any debug endpoint.

## Production checklist

- [ ] `.env` exists only on the server/volume, never in git.
- [ ] `AI_ACCESS` is `owner` or `allowlist`; `AI_ALLOWED_NUMBERS` is reviewed.
- [ ] `AI_GROUP_ALLOWLIST` or `AI_GROUP_MODE=mention` is appropriate for your groups.
- [ ] Provider billing limits/alerts are configured.
- [ ] `data/` is on a persistent volume with restricted permissions and backed up privately (or intentionally not backed up).
- [ ] Auto typing is on by default (`SEND_PRESENCE=off` to disable); `recording` is never sent.
- [ ] `PAIRING_NUMBER` is removed after linking.
- [ ] One instance is running.
- [ ] `/status` shows `connected: true`; logs show no repeated reconnect or auth errors.
- [ ] Linked devices on the phone match the ones you expect.
