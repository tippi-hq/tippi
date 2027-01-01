# tippi

**The open-source alternative to the Claude and ChatGPT desktop apps. Any model, your own
subscription, no tracking.**

tippi is a desktop app for working with AI agents. They can use your files, apps, browser and command
line, and they ask before they do anything risky.

- **Works with the subscription you already have:** Claude, ChatGPT or Gemini. API keys and local
  models work too.
- **No tracking:** no analytics, no telemetry and no tippi account.
- **Not tied to one AI company:** give each agent its own model, and switch whenever you like.

![An agent reads beta feedback, writes a report, and asks before it opens an issue](docs/images/demo.gif)

| System | |
| --- | --- |
| macOS 26 or later, Apple silicon | [Download](https://github.com/tippi-hq/tippi/releases/latest) |
| Linux | [Download](https://github.com/tippi-hq/tippi/releases/latest) (AppImage, x86-64 and ARM) |
| Windows 10 and 11 | Not released yet |

Status: early development. Expect rough edges.

## Use your own subscription

Sign in with the plan you already pay for. There is nothing to buy from tippi.

<img src="docs/images/models.jpg" width="540" alt="tippi's first screen: sign in with a Claude, ChatGPT or Gemini subscription, or use an API key">

| | |
| --- | --- |
| **Subscriptions** | Claude, ChatGPT and Gemini, through Claude Code, Codex and Antigravity, and OpenCode (Mac and Linux) |
| **API keys** | Anthropic, OpenAI, Google, OpenRouter, OpenCode Zen, Kimi, DeepSeek, or any OpenAI-compatible endpoint |
| **Local models** | Ollama, LM Studio and llama.cpp |

An agent can also have up to two backup models, tried in order if its first one fails or hits a limit.

## No tracking

- **We collect nothing about how you use tippi.** The app has no analytics, telemetry or crash
  reporting, and there is no account to sign up for.
- **Your data stays on your computer.** Chats, files and memory are stored there, and keys are
  encrypted.
- **Your prompts don't pass through us.** They go straight to the model you chose. That company, its
  tools such as Claude Code or Codex, and any app you connect follow their own privacy policies. With a
  local model, no AI company sees your prompts.
- **What tippi fetches for itself:** updates, the list of ready-made connectors, app logos (from
  [logo.dev](https://logo.dev)), and tools it needs, such as the small model that searches memory.

You don't have to take our word for it: the code is all here.

## What it does

- **Agents with a job.** Hire one from a [ready-made role](roles), such as researcher, inbox manager
  or software engineer, and edit it to suit you. Agents can hand work to each other.
- **Projects.** Each has its own chats, files, instructions and memory, kept apart from the others.
- **Your apps.** Connect any MCP server, or apps such as Gmail and Linear through
  [Composio](https://composio.dev) with your own key.
- **A browser.** Agents use websites in their own Chrome. You can watch live, and take over to sign in.
- **Coding agents.** Claude Code, Codex, Antigravity and OpenCode can work on your code from a chat.
- **Scheduled jobs.** Ask for something "every weekday at 9" and the result is posted in the chat.
- **Memory.** Agents remember what you tell them. You can read, edit or delete any of it.

## You stay in control

<img src="docs/images/approval.jpg" width="650" alt="An agent asks for approval before it creates an issue, with Deny, Always in this project and Always in this chat">

- **Approvals.** Agents ask in the chat before a risky step. In Manual mode, the default, they also
  ask the first time a chat uses a connected app to change something.
- **Sandbox.** Commands and coding agents can change files only in the project's folders.
- **Undo.** With Git installed, tippi snapshots files before an agent changes them and keeps them for up
  to 14 days, so you can ask for them back. Git-ignored files and files over 100 MB aren't covered.

## Contribute

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first, and [`docs/prd-v1.md`](docs/prd-v1.md) for what is
planned.

## Develop

Requires Node 24.22 or later (`nvm use` reads `.nvmrc`), pnpm 10 and Docker (for the Postgres
contract tests).

```sh
pnpm install
pnpm build
pnpm test        # runs every storage and queue test on SQLite and Postgres
pnpm lint
```

Run the engine with the web UI:

```sh
pnpm build
pnpm --filter @tippi/engine start
```

It prints one JSON line with the URL to open, including its per-launch token.

To work on the UI with hot reload, start the engine on a fixed port and token, then run Nuxt,
which forwards `/v1` to it:

```sh
TIPPI_PORT=4100 TIPPI_TOKEN=<any 32+ characters> pnpm --filter @tippi/engine start
TIPPI_TOKEN=<the same token> pnpm --filter @tippi/web dev
```

### The Mac app

With Xcode 27 or later:

```sh
apps/macos/scripts/bundle.sh          # ad hoc signed, for this Mac
TIPPI_SIGN_IDENTITY="Developer ID Application: BitQit Private Limited (2YQW256Z8K)" \
  apps/macos/scripts/bundle.sh        # release signing
```

The app is written to `apps/macos/build/tippi.app`. Engine logs go to `~/Library/Logs/tippi`.
A local build keeps its data in `~/Library/Application Support/tippi-dev`, apart from an installed
tippi's; set `TIPPI_HOME` to use another folder.
Workspace folders are in `~/tippi`. Commands and coding agents run sandboxed to their workspace
folder with macOS's own sandbox (Seatbelt), so there is nothing to download.

### The Linux and Windows apps

- Linux: [`linux-app.yml`](.github/workflows/linux-app.yml) lists the system packages to install. Then
  run `pnpm build` and `apps/linux/scripts/appimage.sh`.
- Windows: [`windows-app.yml`](.github/workflows/windows-app.yml) has each step, from the icon to the
  installer.

## License

Apache-2.0

tippi is an independent project, not affiliated with Anthropic, OpenAI or Google. Product
names are trademarks of their owners.
