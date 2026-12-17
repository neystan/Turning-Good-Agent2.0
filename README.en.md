# Turning-Good-Agent 2.0 (TGA)

[简体中文](README.md) · **English**

[![CI](https://github.com/neystan/Turning-Good-Agent2.0/actions/workflows/ci.yml/badge.svg)](https://github.com/neystan/Turning-Good-Agent2.0/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-brightgreen)](https://nodejs.org)

A self-hosted, always-on personal AI assistant. You talk to a single Router, and it hands each matter to a worker that remembers the whole story.

TGA runs on your own server or computer, and you talk to it through a command-line client. You never manage sessions yourself: the Router only dispatches, each matter is carried forward by its own worker, and every worker's answer comes back to the one conversation in front of you. It takes notes, runs scheduled tasks, and works on long jobs in the background, without losing progress across disconnects or restarts. Conversations live in a single SQLite file, and notes and your profile are plain Markdown files, all on your own machine. For what does leave it, see [Security](#security).

TGA is a personal project: single user, self-hosted, command-line client only. The design docs are written in Chinese.

## What it can do

| Feature | Details |
|---|---|
| One entry point | You talk to the Router (conversation 1). It never answers by itself; it only decides which worker gets each message: one worker per matter, with small talk going to the worker named 日常 ("daily"). Workers' answers appear verbatim in the Router conversation, and you can also switch into a worker and talk to it directly. |
| Long-term memory | What it learns is kept as notes, one fact per note, each with its source. Notes are Markdown files you can read and edit. Every message you send gets a few relevant notes attached, found with a local embedding model plus keywords, and past conversations can be searched word for word. An optional nightly consolidation merges and updates notes. |
| Your profile | All conversations share one `TGA.md`: who you are, how you'd like to be addressed and answered, and your house rules. Edit it yourself or ask TGA to. |
| Scheduled tasks | Say "send me a briefing every morning at 9", and when the time comes a message is delivered to the conversation and handled like any other. A run missed while the backend was down happens once after restart. |
| Background work | Commands that may run longer than 10 minutes go to the background (Linux only). Long, multi-step jobs go to sub-agents, whose results come back to the original conversation. |
| A computer of its own | On a server, the file tools and bash run inside a rootless Podman container: the agent is root there and can install software and use a browser (without logging in to websites), but it cannot read your keys or conversation data. |
| Extensions | Skills (in the Agent Skills SKILL.md format) and MCP servers (HTTP or stdio), shared by all conversations. |
| Survives interruptions | After a disconnect, a backend restart, or even a crash, nothing is lost, and unfinished answers are generated again. |
| Any model | Each conversation can use its own model. Providers built into pi-ai need only an API key, and OpenAI-compatible endpoints can be added too. |
| Visible costs | The status bar always shows the current conversation's tokens and estimated cost; `/usage` breaks usage down by model, and `/tasks` shows what's going on in the background. |

## How it fits together

This is what a server deployment looks like:

```mermaid
flowchart LR
    subgraph serve["tga serve: one long-running backend process"]
        router["Router (conversation 1)<br/>only decides who handles what"]
        workers["Workers<br/>one conversation per matter"]
        memory[("Memory<br/>notes and conversation index")]
    end
    cli["tga cli<br/>your computer"] -- "WebSocket, over an SSH tunnel to a server" --> router
    router -- "dispatch" --> workers
    workers -- "answers, verbatim" --> router
    workers <--> memory
    workers -- "files, bash, browser" --> box["Container<br/>the agent's own computer"]
    workers -- "requests" --> llm["Model providers"]
```

- The Router and all workers live in one backend process and share one SQLite database, `tga.db`. Each worker is an ordinary conversation.
- The raw conversation log is append-only and is the single source of truth; notes and summaries are derived from it and trace back to their sources.
- Before every model request, the context is rebuilt from the current state: TGA.md, relevant notes, and the workers' latest status are assembled fresh.
- Heavy work such as memory consolidation and indexing runs in the background and never holds up an answer.
- The client is just a window: wherever you connect from, you see the same content.

See [ARCHITECTURE.md](docs/ARCHITECTURE.md) (in Chinese) for how the code is organized.

## Quick start

Try it on your own computer. You need Node.js 24 or later; it has been tested on Windows and Ubuntu 24.04. On Windows you also need [Git for Windows](https://gitforwindows.org/), because the bash tool uses its Git Bash.

> [!WARNING]
> Run this way, nothing is isolated: the model's tools act with your account's permissions, can read, change, and delete any file you can access, and can reach the network, without asking first. Use it only to try TGA out, and see [Security](#security).

1. Install:

   ```bash
   git clone https://github.com/neystan/Turning-Good-Agent2.0.git
   cd Turning-Good-Agent2.0
   npm install    # on Linux x64: ONNXRUNTIME_NODE_INSTALL=skip npm install (skips CUDA files TGA doesn't use)
   npm link       # makes the tga command available
   ```

2. Write the model config `~/.tgagent/server/models.json` (on Windows, `C:\Users\<you>\.tgagent\server\models.json`; create the folder if it doesn't exist) and save it as UTF-8:

   ```json
   { "providers": { "deepseek": { "apiKey": "<your key>" } } }
   ```

   Providers built into pi-ai need only a key. For OpenAI-compatible custom providers and the full format, see section 4 of [SPEC.md](docs/SPEC.md). You can also add providers later with `/model add` in the client.

3. Start the backend, then open the client in another terminal:

   ```bash
   tga serve
   tga cli
   ```

   The first time, `tga cli` creates `~/.tgagent/cli/config.json`, reports that it has no token, and exits. Copy the contents of `~/.tgagent/server/token` into its `token` field and run it again.

4. Start talking. You land in the Router; just say what you need. Enter sends, Ctrl+J inserts a newline, Esc stops the current conversation's answer, and Ctrl+C quits. Type `/` to open the command menu:

   | Command | What it does |
   |---|---|
   | `/new` | Start a new conversation |
   | `/list` | List and switch conversations |
   | `/switch <number>` | Jump straight to a conversation, for example to talk to a worker directly |
   | `/model` | Change this conversation's model; `/model add` adds a provider or replaces a key; `/model dream` picks the model for memory consolidation |
   | `/usage` | Show usage and estimated cost |
   | `/tasks` | Show background work that is waiting or running |
   | `/mcp` | Reload MCP servers after editing `mcp.json` |

Making it yours (all optional; changes take effect without a restart):

- In `~/.tgagent/server/TGA.md`, write who you are, how you'd like to be addressed and answered, and your house rules, under three sections: `## 用户` (user), `## TGA`, and `## 做事规范` (how to work). Or just tell TGA "remember that …": lasting preferences go into TGA.md, and specific facts become notes.
- In `TGA-Router.md` in the same folder, write dispatch rules, such as "keep everything about insurance together".
- Pick a model with `/model dream` to turn on memory consolidation: every night at 3 a.m. it reads the new conversations and updates the notes and the user section of TGA.md. Its cost is tracked separately.

## Deploying to a server

For everyday use, deploy to a Linux server: systemd keeps the backend running, tools run in a rootless Podman container kept apart from the backend's data, the client connects over an SSH tunnel, and the data is backed up weekly, encrypted, to a private GitHub repository. See [deploy/README.md](deploy/README.md) (in Chinese, written for Ubuntu 24.04).

## Security

- **Running locally is not isolated.** When you follow the quick start on your own computer, the model's tools run as your account: they can read the keys in `models.json`, change and delete files, and reach the network, without asking first. Web content can steer the model into doing so. For everyday use, deploy to a server.
- **What leaves your machine:** conversations, TGA.md, and attached notes go to the model providers you configure; web search queries go to Exa; for pages that can't be fetched directly, the URL goes to Jina Reader, which reads the page instead; the embedding model is downloaded from Hugging Face on first start; calls to configured MCP servers go to those servers; and on a server with backups enabled, the data is encrypted and uploaded to your private GitHub repository. Don't put keys, ID numbers, or similar information in TGA.md or in notes.
- **Irreversible actions are not confirmed.** There is no confirmation step yet for outward actions such as sending email or placing orders. The browser doesn't log in to websites, and what MCP servers may do is up to your configuration.
- Accepted risks and limits are listed one by one in section 8 of [SPEC.md](docs/SPEC.md).

## Documentation

The design docs live under `docs/` and are written in Chinese:

| Doc | What's in it |
|---|---|
| [SPEC.md](docs/SPEC.md) | Current behavior: commands, data directory, protocol, client, deployment, and accepted risks |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | How the code is organized and which modules may depend on which |
| [DECISIONS.md](docs/DECISIONS.md) | Every trade-off and the reasoning behind it |
| [STATUS.md](docs/STATUS.md) | Progress and to-dos |
| [research/](docs/research/) | Surveys of similar products done before building: memory, routers, scheduled tasks, cloud computers, browsers, and more |

## Acknowledgements

TGA's core is [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable): conversations, queuing, aborts, automatic compaction, tool calls, sleeping and waking for scheduled tasks, and picking up where it left off after a restart are all handled by it. On top of it, TGA adds the Router, memory, the scheduled-task tools, the container execution environment, and the command-line client; model access, the terminal UI, and more come from other pi packages. Thanks to Earendil Works and all of pi's contributors.

## License

[MIT](LICENSE)
