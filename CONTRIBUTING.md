# Contributing

Thanks for wanting to improve **Connect an AI Agent to WhatsApp**.

## Contributors

- **Me** — [@Dreamucxe](https://github.com/Dreamucxe): creator and maintainer
- **You** — the AI pair programmer (OpenCode) who co-wrote the code, tests and documentation

## Ways to help

- Report bugs with clear reproduction steps and the log lines involved.
- Improve docs, examples and troubleshooting entries.
- Add provider recipes (Ollama, LM Studio, Together, Fireworks, local gateways).
- Add tests for message shapes from different WhatsApp clients.
- Fix issues in voice transcription, sticker handling or group behaviour.

Please **do not** open a public issue containing real phone numbers, API keys, `.env` contents, `data/` files or WhatsApp session data. For security problems, use GitHub's private vulnerability reporting on the repository.

## Development setup

```bash
git clone https://github.com/Dreamucxe/connect-ai-agent-to-whatsapp.git
cd connect-ai-agent-to-whatsapp
npm install
npm test
```

- Node.js 20 or newer.
- No global dependencies required.
- `node scripts/demo.js` runs the agent offline against a local fake provider.
- You do **not** need a WhatsApp account or a real API key to run the test suite.

## Code style

The project is plain CommonJS JavaScript with no build step and no linter config:

- 2-space indentation, single quotes, no semicolons.
- `'use strict'` at the top of every source file.
- Prefer small functions and early returns.
- Keep dependencies minimal. The runtime relies on Node's built-in `fetch`, `FormData`, `Blob` and `AbortSignal.timeout`.
- Log with an existing prefix (`[whatsapp]`, `[ai]`, `[voice]`, `[stickers]`, `[history]`) and never log secrets, keys, tokens or phone numbers.
- Add comments only where the reason is not obvious from the code.

## Tests

```bash
npm test        # runs test/*.test.js with node:test
npm run check   # syntax-check every source file
```

Guidelines for new code:

- Provider calls must be tested with a mocked `fetchImpl`; tests must not hit the network.
- Filesystem tests should use `fs.mkdtemp` in `os.tmpdir()` and clean up or tolerate leftovers.
- Add a regression test for every bug fix.
- Keep WhatsApp-dependent logic behind `extractMessage` and pure helpers so it can be tested with plain objects.

## Project layout

| Path | What it does |
|---|---|
| `src/index.js` | Wiring: config, stores, health server, socket manager, shutdown |
| `src/config.js` | Environment parsing and validation |
| `src/whatsapp.js` | Baileys connection, message normalization, sending, media download |
| `src/agent.js` | Agent pipeline, prompt building, provider calls, commands, rate limits |
| `src/transcribe.js` | Voice-note transcription with fallbacks and caching |
| `src/memory.js` | Per-chat history persisted as JSON |
| `src/stickers.js` | Shared sticker library and optional vision tagging |
| `docs/` | Setup, environment, deployment, architecture, security, troubleshooting |
| `test/` | Offline unit tests |
| `scripts/demo.js` | Offline end-to-end demo with a fake provider |

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before adding a new feature; it lists extension points such as commands, message types, providers and storage.

## Pull request checklist

- [ ] `npm test` passes.
- [ ] `npm run check` passes.
- [ ] New behaviour has tests (or a clear explanation why it cannot be unit-tested).
- [ ] Docs updated for new or changed environment variables, commands or behaviour.
- [ ] No secrets, real phone numbers, session files, `.env`, `data/` or generated logs are staged.
- [ ] `.env.example` updated if a new variable has a safe default.
- [ ] Existing features still work with the safe defaults (`AI_ACCESS=owner`, mention-only groups, no presence).

Check what you are about to commit:

```bash
git status --short
git diff --cached --stat
```

## Commit messages

Short imperative subject, optional body explaining the why:

```
Add fallback transcription model
Fix quoted voice notes losing media keys
Document Render persistent disk setup
```

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
