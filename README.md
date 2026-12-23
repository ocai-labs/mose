# Mose

A personal agent that runs on your own computer: one ongoing chat, side topics, long-term memory, scheduled tasks and a browser you can watch and take over.

The agent loop runs in Mose's own host process, built on the [AI SDK](https://ai-sdk.dev). The host owns the conversation history, the context windows, the memory and the tools; the model is a service you choose in Settings → AI services.

## Requirements

- Node.js 24 or newer, and pnpm (the version is in `package.json`)
- Docker, running (Docker Desktop on Windows and macOS)

## Run it

```bash
pnpm install
pnpm host:docker            # build, start in the background and open the page
pnpm host:docker logs -f    # follow its output; also stop, down, ps…
```

The page is at `http://127.0.0.1:8787/`. On the first visit you create the account. Connect a model in **Settings → AI services**: a ChatGPT sign-in, an API key, or a local OpenAI-compatible server. An `AI_GATEWAY_API_KEY` in the environment or in `.env` also works.

Signing in with ChatGPT uses an interface that is not a published API; it can change without notice.

## Security notes

- The host container mounts Docker's socket to drive the sandbox, so whoever controls the host process controls Docker on that machine.
- Create the account before you turn on LAN access (`MOSE_LAN=on`) or a public address, and use a strong password.
- LAN access is plain HTTP: use it only on a network you trust.
- State (conversations, memory, saved sign-ins) is in `~/.mose-next`; `MOSE_STATE_DIR` changes that.

## Layout

| Path | What it is |
| --- | --- |
| `apps/host` | The host: agent loop, chat, memory, schedules, tools, HTTP and WebSocket server |
| `apps/web` | The web page (React) |
| `box/stack` | The Docker sandbox: browser, files and command-line containers |
| `packages/protocol` | Messages between the host and the page |
| `packages/browser-tools` | The browser tools the agent uses |
| `packages/chatgpt` | ChatGPT sign-in and model access |

## Develop

```bash
pnpm typecheck
pnpm test
pnpm check                    # Biome
pnpm --filter @mose/web mock  # the page with a scripted host, no model or Docker
```

## License

[MIT](LICENSE)
