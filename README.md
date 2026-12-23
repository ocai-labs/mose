# Mose

A personal agent for the long term, running on your own computer. You keep **one ongoing main chat** with it and open **side chats** for things that deserve their own thread. It has a **long-term memory** made of plain Markdown files, **reminders and scheduled tasks**, a command line, and a **browser of its own** in Docker that you can watch and take over at any time.

The agent loop is Mose's own, built on the [AI SDK](https://ai-sdk.dev). The model is a service you choose: a ChatGPT sign-in, an API key, or a server you run yourself.

![Mose in a side chat: the question, the browser step with its result, the answer, and the Activity panel on the right](.github/assets/screenshot.png)

*The screenshots on this page come from the scripted mock (`pnpm --filter @mose/web mock`): invented conversations, no model or account involved.*

Mose is made for one person on their own computer. Do not run it as a service for other people.

- [Why Mose](#why-mose)
- [Get started](#get-started)
- [Daily use](#daily-use)
- [Design](#design)
- [Security](#security)
- [Reference](#reference)
- [Development](#development)

## Why Mose

An assistant for everyday life sees a lot: your errands, your plans, the sites you are signed in to. Mose keeps the records of it on your side.

- **Your data stays on your computer.** Conversations, memory and saved passwords are in one folder, browser sign-ins and work files in Docker volumes. What a turn needs is sent to the model service you chose, and nowhere else by Mose itself.
- **You pick the model, per use.** Chat, browsing and background work can each run on a different service. A server on your own machine that speaks the OpenAI API works too.
- **Memory you can read.** It is a folder of Markdown files with a Git history, not an opaque profile. You can open it, correct it and see what changed and when.
- **A browser at home.** Agents that browse from a data center are often blocked or challenged. Mose's browser goes out through your own network, like you do, and when a site needs a human it hands you the mouse.

## Get started

### Requirements

| | |
| --- | --- |
| System | Windows or macOS with Docker Desktop, or Linux with Docker Engine |
| Software | Node.js 24 or newer, pnpm (the version in `package.json`), Docker running |
| Memory | The browser container may use up to 3 GB and the command-line container up to 2 GB, so give Docker 6 GB or more if you can |
| Model | A ChatGPT account, an API key, or an OpenAI-compatible server |

On Windows, WSL2 gives Docker half of your RAM by default. `docker info` shows how much it has; `memory=6GB` under `[wsl2]` in `%UserProfile%\.wslconfig` changes it (then `wsl --shutdown` and restart Docker Desktop).

### Run it

```bash
pnpm install
pnpm host:docker            # build, start in the background and open the page
pnpm host:docker --no-open  # the same, only printing the address
pnpm host:docker logs -f    # follow its output; also stop, down, ps…
```

On Windows PowerShell, use `pnpm.cmd` if script execution is blocked. The first start builds the images and takes several minutes.

1. The page opens at `http://127.0.0.1:8787/`. **Create the account**: a username and a password of at least 8 characters. This works only from the computer running Mose.
2. Connect a model in **Settings → AI services**.
3. Say hello. Mose introduces itself and asks what to call it.

Mose comes back whenever Docker starts. To update, pull and run `pnpm install` and `pnpm host:docker` again.

![Settings, AI services: the connected services and which one each use runs on](.github/assets/ai-services.png)

Signing in with ChatGPT uses an interface that is not a published API. It can change without notice, and is for your own personal use. Dictation through that sign-in uploads the recording to your ChatGPT account, which keeps it for 30 days; an API key or a local speech service does not go through it.

### From your phone and other devices

**On your home network.** Create the account first, then start with `MOSE_LAN=on`:

```bash
MOSE_LAN=on pnpm host:docker
```

Settings → Devices shows the address and a QR code. While there is no account, Mose stays on this computer even with `MOSE_LAN=on`, so nobody else on the network can create it first. LAN access is plain HTTP: use it only on a network you trust.

**From anywhere, with Tailscale.** Turn on **Settings → Devices → Remote access** and sign in to Tailscale with the link shown. Mose starts a Tailscale container that joins your tailnet as its own machine; nothing is installed on the computer. Then choose who can open the page:

- **Only my devices** (Tailscale Serve, recommended)
- **Anyone with the link** (Tailscale Funnel): the page is on the open internet, and your password is what protects it. Pick a strong one.

**Your own proxy.** Start with `MOSE_PUBLIC_URL=https://pi.example.ts.net` if you already run Tailscale or another HTTPS proxy on the machine and point it at port 8787. It takes the place of Remote access.

## Daily use

### Main chat and side chats

The **main chat** is one conversation that never ends. Reminders, the daily review and quick questions belong there. A **side chat** has its own history and context, for one trip, one purchase, one project. You open them; Mose opens one only when you tell it to. Up to three side chats work at the same time, and the main chat never waits for them.

You can write while Mose works: your message joins the running turn at its next step, or stops it if you choose Stop.

### Browser

When a page has to be opened, clicked through or read, a **browser card** shows what is happening. **Browser** at the top right shows the live view. When a site asks for a sign-in, a code or a CAPTCHA, Mose waits and asks you to **take over**: your mouse and keyboard then control that browser until you hand it back.

For sites it should sign in to by itself, save the password in **Settings → Passwords** or on the card that appears in the chat. The model never sees it (see [Security](#security)).

### Reminders and scheduled tasks

"Remind me at six" makes a **reminder**: a message at its time, with no model call. "Check this every morning" makes a **scheduled task**: the host starts a turn at each time and the answer is the report. A run that finds nothing new says so in Activity instead of filling the chat. Recurring tasks run every 15 minutes at most.

Once a day, at the start of the hours you allow, a **morning review** looks at what finished in side chats while you were away and tells you only what is worth telling.

### Goals

A goal is something you pursue over time: a price to wait for, an application to see through. Mose agrees with you on when it counts as done, creates the tasks that track it, and each run adds to its timeline. Pausing or finishing a goal does the same to its tasks.

![Goals: one in progress with its next check, one paused](.github/assets/goals.png)

### Ideas

At most once a night, one model call suggests a few things Mose could do for you, each with the source it came from. **More like this** and **Not interested** shape the next batch; a dismissed idea does not come back. You can turn it off.

![Ideas: suggestions with their source, and buttons to start, ask for more or dismiss](.github/assets/ideas.png)

### Library

Documents and presentations Mose writes, files and images you send it, and the memory files themselves, with one search across them.

![Library: recent documents and the full list](.github/assets/library.png)

### Connectors

**Settings → Connectors** adds MCP servers by their `https` address. Their tools join every turn under names of their own. The tool definitions are pinned when you add a server, because the model reads them on every turn.

The page is in English and Chinese. Voice calls are not available yet; the button is a preview.

## Design

![Architecture: your browser talks to the host container, which drives the agent-core, browser, files and work containers; the host calls the model service](.github/assets/architecture.svg)

### The host decides, the model proposes

One Node.js process, the **host**, owns everything that has to be right: the history, when a context ends, what enters memory, who has the browser, when a task runs. The model is called for language and judgement, and its output passes checks in ordinary code before it changes anything. A prompt can ask a model to behave; only code can make sure.

Some places where that shows:

- **Every tool call goes through one wrapper** that checks the call belongs to the running turn, handles Stop, draws the step card and removes saved secrets from what the model and the page get to see.
- **Some actions need your own message.** Creating a goal or opening a side chat works only in a turn you started, not in a scheduled run.
- **Finished steps are stored before the next one starts**, so a restart in the middle of a turn loses little.

### One conversation, many context windows

A chat that never ends does not fit in a model's context. Instead of cutting off old messages, the host moves the conversation to a **new window**: it writes a summary, and the next window starts from that summary, the recent journal and the latest messages. You see a divider you can open; your visible history stays whole.

| When | What happens |
| --- | --- |
| You come back after 30 minutes and the window holds 30,000 tokens or more | New window before your message |
| A turn ended above 50 % of the context | Summary between turns, new window before the next one |
| Usage is above 70 % | New window before the next turn |

It never happens in the middle of a turn. The summary is prepared while you are idle, so you rarely wait for it.

### Memory in files

| File | Contents | In every prompt |
| --- | --- | --- |
| `SOUL.md` | Name, persona and tone. Yours to edit | Yes |
| `USER.md` | Your profile and preferences | Yes |
| `NOW.md` | Open matters, each with a date | Yes |
| `AGENTS.md` | Working methods and lessons, not facts about you | Yes |
| `INDEX.md` | Generated list of the other files | Yes |
| `people/`, `projects/`, `topics/` | Details | Read when needed |
| `journal/` | One file per day, written from the conversations | Read when needed |
| `dreams/` | Mose's nightly reflection on how it worked with you | Its synthesis only |
| `inbox.md` | Notes waiting to be reviewed | No |

Information moves in stages. During the day, notes go to the inbox and conversations are summarized into the journal. At night, when you are idle, **consolidation** sorts the inbox into the right files and rewrites those files whole, so they stay short instead of growing forever. Each run is one Git commit.

The checks matter more than the prompts here:

- **A note must quote its source.** The host looks the quote up in the conversation. A note whose quote is not there, or that only the assistant said, is marked untrusted.
- **What was learned while browsing is untrusted**, because a page could be written to sound like you. Untrusted notes enter memory only when something else confirms them.
- **Secrets are dropped.** Lines that look like passwords, keys, codes, card or ID numbers are not written.
- **What you asked for stays.** "Remember that…" pins the fact (📌), and consolidation may not remove it.

Search over memory and past chats is SQLite full-text search on your computer; nothing is sent to an embedding service.

### Browsing as delegated work

Pages are long, and most of what is on them does not matter afterwards. So the chat agent can hand a goal to a **browser agent**, which can run on its own, cheaper model. It has its own compact history, works through the pages, and reports back in fixed fields. Only the report reaches the conversation. If you interrupt or a site needs you, the task pauses with its progress kept and continues from there.

There is one browser. A turn takes it for the whole turn, others wait their turn, and while you have taken over, the agent's tools do not act. If Chromium hangs, the host restarts it; a site that keeps crashing it is not opened again for 24 hours.

### The containers

| Container | What it does | Network | Limits |
| --- | --- | --- | --- |
| `host` | Agent loop, state, web page | Published on 127.0.0.1 by default | |
| `agent-core` | Browser tools, takeover lock | Only the internal one, to the browser | 512 MB, 0.25 CPU |
| `browser` | Chromium and its live view | Internal, and the internet | 3 GB, 2 CPU |
| `work` | The model's command line, in `/work` | A separate one to the internet | 2 GB, 2 CPU |
| `files` | The host's way into `/work` | None | 128 MB, 0.25 CPU |

They are split by what they must not reach. Commands the model runs cannot touch the browser's sign-ins, because `work` shares neither a volume nor a network with `browser`. The host reads and writes work files through a container without a network.

### The page

A React app talking to the host over one WebSocket, with every message described by a schema in `packages/protocol`. The conversation is plain chat bubbles, and work appears as cards that say what is being done in words, not as raw tool calls. If the connection drops, the page catches up from the host's state rather than guessing.

## Security

**What is in place**

- **One account.** The page, its API and its WebSockets need a session. The password is kept as an argon2id hash. Repeated wrong passwords make that address wait, also behind a proxy. The account can be created only from the computer running Mose.
- **Sandboxed containers.** Read-only root filesystem, no Linux capabilities, `no-new-privileges`, a non-root user, memory and process limits. None of them publishes a port.
- **Kept off your network.** Firewall rules on Docker's side block the browser and the command line from your LAN, private addresses and the Docker host. The sandbox does not start if the rules cannot be put in place. DNS (port 53) is the exception, so names resolve.
- **Passwords the model never sees.** Saved sign-ins are encrypted (AES-256-GCM). The host decrypts one only to type it into an `https` page of that site, and removes saved passwords from tool output.
- **Pictures wait for you.** A web picture in a reply loads only when you click it, and through the host. Otherwise a manipulated reply could carry words of your chat away in a picture's address.

**What Mose does not protect you from**

- **It acts without asking for approval each time.** The browser may visit any site and the model runs commands in its container. A page can try to mislead it. Give it accounts of its own where you can, and do not leave it signed in where a mistake would be costly.
- **Link cards load by themselves.** For a link shown as a card in a reply, the host reads that page to show its title and picture, so the site sees the address.
- **The host controls Docker.** It mounts Docker's socket to drive the sandbox, so whoever takes over the host process controls Docker on that machine.
- **State is not encrypted as a whole.** Conversations and memory are ordinary files, and the key for saved passwords is next to them unless you set `MOSE_VAULT_KEY`. Use disk encryption.
- **The model service sees what is sent to it.** Its privacy terms apply.

## Reference

### Where things are

| Location | Contents |
| --- | --- |
| `~/.mose-next/transcript.db` | Conversations, schedules, delegated tasks |
| `~/.mose-next/memory/` | Memory files, a Git repository |
| `~/.mose-next/memory-index.db` | Search index; rebuilt at start |
| `~/.mose-next/account.json` | Your account and its sessions, as hashes |
| `~/.mose-next/credentials.json`, `vault.key` | Saved passwords, encrypted, and their key |
| `~/.mose-next/services.json`, `chatgpt.json` | Model services with their keys, and the ChatGPT sign-in |
| `~/.mose-next/settings.json`, `goals.json`, `ideas.json`, `connectors.json` | Settings and lists |
| Docker volume `mose-box_work` | Work files, documents and uploads (`/work`) |
| Docker volume `mose-box_browser-home` | The browser's profile, with its sign-ins |

If a new version changes the database's layout, the old file is copied to `transcript.db.v….bak` next to it and Mose starts with an empty history. There is no automatic migration yet.

### Environment variables

Set them in the shell; those marked `.env` are also read from a `.env` file in the repository's root.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_GATEWAY_API_KEY` (`.env`) | none | Vercel AI Gateway key, instead of adding a service in Settings |
| `MOSE_MODEL` (`.env`) | `deepseek/deepseek-v4.1-flash` | The model used with that key |
| `MOSE_LAN` (`.env`) | off | `on` publishes the page on the home network |
| `MOSE_PUBLIC_URL` (`.env`) | none | The page's public HTTPS address behind your own proxy |
| `MOSE_TRUSTED_PROXIES` (`.env`) | Docker's gateway | Proxy addresses whose forwarding headers are believed |
| `MOSE_HOST_PORT` | `8787` | The port on this computer |
| `MOSE_STATE_DIR` | `~/.mose-next` | The state folder |
| `MOSE_SCHEDULE_MIN_INTERVAL` | `15` | Shortest interval of a recurring task, in minutes |
| `MOSE_TRACE_DIR` | none | For debugging: writes each conversation's model calls to this folder. It contains your chats |

Read by the host process itself (`pnpm host:docker` does not pass these into the container): `MOSE_VAULT_KEY`, `MOSE_BACKGROUND_MODEL`, `MOSE_CONTEXT_WINDOW`, `MOSE_CONTEXT_BUDGET`, `MOSE_CTX_*` and `MOSE_MAX_TOPIC_TURNS`. They are described in [config.ts](apps/host/src/config.ts).

### Troubleshooting

**Forgotten password.** Reset the account; conversations and memory stay, and every browser is signed out. With LAN access on, run `pnpm host:docker` afterwards so that the page is on this computer only while you create the new one.

```bash
pnpm host:docker exec host pnpm account:reset
```

**"This page cannot sign in from here."** The account can be created only on the computer running Mose, at `http://127.0.0.1:8787/`.

**The LAN block could not be put in place.** The host runs [lan-block.sh](box/stack/scripts/lan-block.sh) through a short-lived privileged container. Check that Docker allows those: `docker run --rm --privileged alpine true`.

**The port is in use.** Start with another one: `MOSE_HOST_PORT=8788 pnpm host:docker`.

**The address on the home network changed.** Run `MOSE_LAN=on pnpm host:docker` again; it reads the computer's addresses at start.

### Uninstall

```bash
pnpm host:docker down
docker compose -p mose-box down -v
```

The second command deletes the work files and the browser's sign-ins. Then delete `~/.mose-next`, which holds your conversations and memory.

## Development

| Path | What it is |
| --- | --- |
| [apps/host](apps/host/) | The host: `chat` (turns, windows), `memory`, `browser`, `tasks`, `schedules`, `review`, `goals`, `ideas`, `credentials`, `model`, `server` |
| [apps/web](apps/web/) | The page: React, Tailwind CSS, shadcn/ui |
| [box/stack](box/stack/) | The sandbox containers, the LAN block and their isolation tests |
| [packages/protocol](packages/protocol/) | Messages between the host and the page |
| [packages/browser-tools](packages/browser-tools/) | The browser tools the agent uses |
| [packages/chatgpt](packages/chatgpt/) | ChatGPT sign-in and model access |

```bash
pnpm typecheck
pnpm test
pnpm check                                # Biome
pnpm --filter @mose/web mock              # the page with a scripted host, no model or Docker
pnpm --filter @mose/stack test:docker     # the sandbox's own checks; needs Docker
```

## License

[MIT](LICENSE). `box/stack/docker/seccomp-browser.json` is adapted from Docker's default profile and keeps its Apache License 2.0 ([LICENSE.moby-profiles](box/stack/docker/LICENSE.moby-profiles)).
