# Deploying

The bot is a single long-running Node.js process. Two things matter in production:

1. **Persistent storage for `data/`** — otherwise every restart logs the WhatsApp session out and you have to scan a QR code again. The session (`data/auth/`), chat history and stickers all live there.
2. **Exactly one running instance per WhatsApp number** — two instances fight over the same session and one will be disconnected (440 `connectionReplaced`).

The process exposes a small HTTP server for platform health checks:

- `GET /health` → `{"ok":true}` (also `GET /`)
- `GET /status` → connection state, uptime, chat count, sticker count, stopped flag, pairing status (no pairing code, phone numbers or message content)
- `GET /connect` → optional PIN-protected page for live status, pairing codes and reconnect (enabled by `CONNECT_PIN`)

Set `PORT=0` to turn the HTTP server off.

## First: link the WhatsApp number

On a laptop you can link locally, then copy the session to the server. On a server, the easiest flow is to deploy first and link from the logs.

- **QR code in logs:** start the deployed service and open its logs. The QR is printed as ASCII art. Scan it with **WhatsApp → Linked devices → Link a device**.
- **Pairing code (recommended for remote servers):** set `PAIRING_NUMBER` to the WhatsApp number being linked, start the service, read `Pairing code for +...: ABCD-EFGH` in the logs, then on the phone choose **Linked devices → Link with phone number**. Remove `PAIRING_NUMBER` afterwards.
- **Connect page (best for Render/Railway and for re-linking later):** set `CONNECT_PIN` to a secret PIN, open `https://YOUR-SERVICE/connect`, enter the PIN, then tap **Get code for saved number** (or enter another allowed number). Enter the 8-character code on the phone. When the session logs out, a fresh code is generated on the page automatically. No redeploy is needed: the session is replaced in place and the socket reconnects.

The page is protected by a signed `HttpOnly` cookie, CSRF tokens on every action and a login rate limit of 5 failed PINs per 10 minutes. Without `CONNECT_PIN` the route is disabled.

---

## Render (Blueprint included)

The repository contains `render.yaml`. It creates a web service with a persistent disk mounted at `/opt/render/project/src/data` and `DATA_DIR` pointing at it.

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo, and apply.
3. Fill the secret environment variables in the Render dashboard:
   - `OWNER_NUMBER`
   - `AI_API_KEY`
   - `AI_BASE_URL` and `AI_MODEL` if you do not want the defaults
4. Set `CONNECT_PIN` to a secret PIN (and optionally `PAIR_NUMBERS`). For the first link open `https://YOUR-SERVICE.onrender.com/connect`, unlock with the PIN and generate a pairing code. If you prefer the logs, add `PAIRING_NUMBER` for the first deploy, then remove it.
5. Check `https://YOUR-SERVICE.onrender.com/status` for `connected: true` and the connection state.

Notes:

- **Free plan vs disk:** Render's free web services do not support persistent disks. Without one, the filesystem is wiped on each deploy/restart, so the WhatsApp session is lost and you must re-link. The blueprint uses `plan: starter` because it includes the disk. If you stay on the free plan, keep `CONNECT_PIN` set: the Connect page lets you re-link with a code in seconds after a restart, and `AUTO_PAIR` shows a fresh code automatically when a wiped instance starts unpaired — or use a VPS/Fly.io/Railway with a volume.
- The blueprint sets `buildCommand: npm ci` and `startCommand: npm start`, with health check path `/health`.
- Keep the service at one instance. Do not enable autoscaling.

### Manual Render setup (without the blueprint)

- **New → Web Service**, connect the repo.
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/health`
- Runtime: Node (set `NODE_VERSION=22` if needed)
- Add the environment variables from `.env.example` in the dashboard.
- Add a disk mounted at `/opt/render/project/src/data` and set `DATA_DIR=/opt/render/project/src/data`.

---

## Railway

1. Create a new project from the GitHub repo. Railway detects Node and runs `npm start`.
2. Add a **Volume** to the service with mount path `/app/data`.
3. Set variables under **Variables**:
   - `DATA_DIR=/app/data`
   - `OWNER_NUMBER`, `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`, ...
   - optionally `PAIRING_NUMBER` for the first deploy
4. `PORT` is provided by Railway automatically; do not override it.
5. Deploy and watch **Deploy Logs** for the QR or pairing code.
6. Check `https://YOUR-APP.up.railway.app/health`.

Keep replicas at 1.

---

## Fly.io

Fly runs the included `Dockerfile` and supports volumes.

```bash
# one-time install of flyctl, then:
fly launch --no-deploy

# create a 1 GB volume in the same region as the app (see fly.toml)
fly volumes create data --size 1 --region iad
```

Make sure `fly.toml` mounts it and points `DATA_DIR` at the mount:

```toml
[mounts]
  source = "data"
  destination = "/app/data"

[env]
  DATA_DIR = "/app/data"
  PORT = "3000"
```

Set secrets (secrets are encrypted and not stored in the repo):

```bash
fly secrets set \
  OWNER_NUMBER=2348012345678 \
  AI_API_KEY=your-key \
  AI_BASE_URL=https://api.groq.com/openai/v1 \
  AI_MODEL=llama-3.3-70b-versatile
# optional for first link:
fly secrets set PAIRING_NUMBER=2348012345678

fly deploy
fly logs
```

Set `min_machines_running = 1` and `max_machines_running = 1` in `fly.toml` (or scale to one machine: `fly scale count 1`) so only one instance runs. Open `https://YOUR-APP.fly.dev/health` to verify.

---

## Docker on any VPS

```bash
git clone https://github.com/Dreamucxe/connect-ai-agent-to-whatsapp.git
cd connect-ai-agent-to-whatsapp

cp .env.example .env
# edit .env

docker build -t whatsapp-ai-agent .

docker run -d \
  --name whatsapp-ai-agent \
  --restart unless-stopped \
  --env-file .env \
  -p 3000:3000 \
  -v "$PWD/data:/app/data" \
  whatsapp-ai-agent

docker logs -f whatsapp-ai-agent
```

The container's `DATA_DIR` defaults to `/app/data`, and the volume keeps the session, history and stickers. Watch the logs for the QR code or pairing code. Update with:

```bash
git pull
docker build -t whatsapp-ai-agent .
docker rm -f whatsapp-ai-agent
# run the same docker run command again; the data volume on the host is reused
```

If you use a reverse proxy, expose only `/health` (and optionally `/status`) — never expose an admin panel that does not exist yet, and do not proxy WhatsApp traffic (the socket is outbound only).

---

## VPS with PM2 or systemd

```bash
cd /opt/whatsapp-ai-agent
npm ci --omit=dev
cp .env.example .env   # edit it
npm test               # optional sanity check

# PM2
npm install -g pm2
pm2 start src/index.js --name whatsapp-ai-agent
pm2 save
pm2 startup
pm2 logs whatsapp-ai-agent
```

Or systemd (`/etc/systemd/system/whatsapp-ai-agent.service`):

```ini
[Unit]
Description=WhatsApp AI Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/whatsapp-ai-agent
ExecStart=/usr/bin/node src/index.js
EnvironmentFile=/opt/whatsapp-ai-agent/.env
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now whatsapp-ai-agent
journalctl -u whatsapp-ai-agent -f
```

Use Node 20+ from your distro or NodeSource, and make sure the `data/` directory is owned by the service user.

---

## Backups and migration

`data/` is the whole state. To move servers:

1. Stop the old process.
2. Copy `data/` (including `data/auth/`, `history.json`, `stickers/`) to the new server's mounted volume.
3. Start the new process. It reconnects with the same session without a QR.

Treat a backup of `data/auth/` like a password. If it leaks, remove the linked device in WhatsApp and delete `data/auth/`.

## Updating

1. Pull the new code (or redeploy from GitHub).
2. Run `npm ci`.
3. Restart the process. The volume keeps `data/` intact.

If a release changes the Baileys version and the saved session becomes unreadable, the logs show `badSession` or `loggedOut`; delete `data/auth/` and link again.

## Multiple numbers

The bot handles one WhatsApp account (plus the people who message it). To run several bot numbers, deploy one process per number, each with its own folder and volume:

- separate `DATA_DIR`
- separate WhatsApp number and `PAIRING_NUMBER`
- separate `OWNER_NUMBER` / allowlist as needed
- separate ports if they run on the same host
