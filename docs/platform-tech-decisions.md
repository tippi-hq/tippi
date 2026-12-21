# Platform Tech Decisions (v1)

2026-12-14 · Naveen Gupta · Companion to `agent-working-principles.md`

## Foundations

- Built from scratch.
- Apache-2.0 open-source core, plus a paid hosted cloud. The self-hosted cloud matches the hosted cloud.
- Local and cloud ship together, on one engine.
- TypeScript for the engine, plugins, SDK and web UI. No Rust.
- **Stack** (decided 2026-12-14):
  - **APIs:** NestJS with the Fastify adapter, for the engine, the cloud platform and the relay.
  - **Web UI:** Nuxt and Vue 3, in SPA mode with a static build.
- **Stack details** (decided 2026-12-15):
  - **Tooling:** pnpm workspaces, Biome, Vitest, Zod, Node 24 LTS (24.15 or later, which Nuxt requires), TypeScript 7.
    - The web UI is type-checked with `vue-tsc`, which needs TypeScript's JavaScript API. TypeScript 7 doesn't have one, so `apps/web` alone pins TypeScript 6 for type checking.
    - Biome lints and formats `.vue` files too (its Vue template support is turned on), so there is no ESLint.
  - **UI components:** Nuxt UI. Icons are bundled at build time, and the engine serves the UI with a content security policy that allows only its own origin. The UI makes no requests to fonts, icon or other CDNs.
    - **App logos** are the one exception (decided 2026-12-16): connector and model-provider logos load as images from logo.dev (`img-src https://img.logo.dev`), with its publishable key. The request names the app (for example `github`), so logo.dev learns which apps the user has connected or is browsing; nothing else is sent. When logo.dev has no logo, the UI shows the app's first letter.
  - **Chat Markdown:** `@comark/nuxt` (MIT), the renderer Nuxt UI documents for chat (decided 2026-12-15). It renders a reply as it streams and styles it with Nuxt UI's prose components. Replies are model output, so its default plugins are off: raw HTML shows as text, component syntax isn't parsed, and an allowlist of plain Markdown tags drops images, whose URLs could carry data out. Its only non-MIT dependency, `argparse` (PSF-2.0, permissive), belongs to `js-yaml`'s command line and never reaches the bundle.
  - **Live events:** a `/v1/events` WebSocket served with `ws`, because Node includes only a WebSocket client. It sits behind the same Host, Origin and token checks as the HTTP API.
  - **Data layer:** Kysely. Locally the engine uses Node's built-in `node:sqlite` (no native addon, so it packs into one binary) with sqlite-vec and FTS5.
- Thin native Swift shells for macOS and iOS, embedding the shared web UI.

## Components

1. **Agent engine:** one codebase. Runs locally (SQLite) or multi-tenant in the cloud (Postgres). Serves the web UI.
2. **Cloud platform:** accounts, API gateway, sandbox fleet, storage, switchover. Self-hostable.
3. **Sandbox:** every command and coding agent runs in an OS sandbox bound to its project's folders.
4. **Web UI:** one Nuxt/Vue codebase. Its static build is served by the engine and bundled into iOS. No Nuxt server at runtime.
5. **macOS app** and **iOS app:** thin Swift shells.
6. **Relay service (our servers):** one small service for:
   - device registration
   - push (content-free, encrypted pings)
   - the Composio connector proxy

   Users can opt out of each.

## Engine

- Node LTS. On the desktop the app bundle carries its own Node runtime and the deployed engine, so users install nothing (decided 2026-12-15, replacing "a single binary"). Node's single-executable apps don't fit an ESM engine that loads modules lazily and a native SQLite extension. The app signs ad hoc for local builds, and with the BitQit Developer ID, hardened runtime and notarization for releases.
  - **What the app carries** (decided 2026-12-17, TP-253). The 0.1.0 DMG was 489 MB, and only about 3 MB of it was our code. The engine now ships as an esbuild bundle of the compiled engine (esbuild runs over `tsc` output, because it can't emit the decorator metadata Nest needs), plus the only packages that must stay files: `onnxruntime-node` and `sqlite-vec` (native code, darwin-arm64 only) and `codex-acp` (its own process). Node and the Swift shell are stripped of local symbols. There are no source maps, type definitions or other platforms' binaries. A bundled licence file keeps the notices of every bundled package. The budget is 200 MB for the app and 60 MB for the DMG (LZMA); the app was 177 MB and the DMG 48 MB when it was set. `apps/macos/scripts/check-bundle.sh` enforces it in the release workflow; see AGENTS.md > Build & packaging.
  - **Mac releases** (decided 2026-12-16; daily since 2026-12-17; at midnight UTC since 2026-12-18). Once a day (05:30 India time), the newest `main` commit that passed CI, if it isn't released yet, builds the app, signs it with the Developer ID, notarizes and staples a DMG, and publishes it as a GitHub release (`.github/workflows/release-mac.yml`, which can also be run by hand). The signing secrets live in a `release` environment that only `main` can use. Each release raises the patch version by one past the last `v*` tag; major and minor come from `apps/engine/package.json`. The **build number** counts releases (CFBundleVersion), so "30 builds behind" means 30 releases; local builds are build 0 and never update. Each release is also published to the update feed (see Apps › updates).
- Ready in under 1 s locally, under 2 s on a server. NestJS boot time is measured in CI against this.
- Strict TypeScript, schema validation at boundaries, few pinned dependencies.
- **API layer:** NestJS handles transport and wiring only. The task loop, journal, queue, sandbox, memory and policies are plain TypeScript with no Nest imports. Validation uses Zod schemas from the shared protocol package.
- **Outer loop (ours):** tasks, the four stages, Waiting, approvals, delegation, tenancy.
- **Inner loop (Vercel AI SDK `ToolLoopAgent`):** model calls, tools, streaming, retries. Moving to an agent's backup model is ours (see Models).
- **Our inner-loop policies:** compaction, offloading large outputs, prompt caching, loading tools per task, evals per role.
- **Durability:** an append-only journal per task. Each model turn and tool call is committed before acting, so a crash resumes from the last step. Side effects record intent and result, using idempotency keys.
- **Queue and scheduler:** the database is the queue, through our own thin layer. No Redis. See `queue-design.md`.
  - Shared logic: wake times, priorities, retries with backoff, leases with heartbeats, deduplication, rate limits.
  - **Scheduled jobs** (decided 2026-12-17; un-deferred, playbooks stay deferred). A job is set up in a chat and each run posts there. A schedule is a five-field cron pattern or a single time, with an optional pinned IANA zone; otherwise it follows the Mac's zone. croner (MIT, no dependencies) works out next runs, because cron with time zones and daylight saving is easy to get wrong by hand. Each next run is one `cron` job in the queue, so no scheduler loop exists. A run reads the chat so far like a reply does, but a CLI agent starts a new session for it rather than resuming the chat's, since no user message started it. See `queue-design.md`.
  - Two small adapters handle claiming and wake-ups:
    - Postgres: `SKIP LOCKED` and LISTEN/NOTIFY.
    - SQLite: one writer and in-process events.
  - Timestamps are stored as epoch milliseconds.
  - One contract test suite runs against both backends.
- **CLI agents:** Claude Code, Codex and Antigravity run as ACP workers for coding and specialised tasks.
  - **How they run** (decided 2026-12-19, TP-272, replacing 2026-12-15). Each CLI is the user's own install with the user's own sign-in. The engine drives it over ACP: our small adapter for Claude Code (`claude -p`), the bundled `codex-acp`, and `agy acp`. Every run, for coding or for a chat reply, runs in the project's sandbox (see Sandboxes) under that CLI's own profile, with the project as its working folder. The CLI's own tools are on; its own sandbox and permission prompts are off (`--permission-mode bypassPermissions` with its sandbox setting off, Codex's full-access mode, `--dangerously-skip-permissions`), because tippi's sandbox bounds the whole run.
  - **The Codex CLI isn't in the app** (decided 2026-12-17, TP-253). It's 350 MB. The engine uses the user's own `codex` if it is at least the version `codex-acp` is built for. Otherwise it downloads that version's darwin-arm64 npm tarball once into `<home>/tools/codex` and checks it against the sha512 in `pnpm-lock.yaml`, with a test keeping the two in step. The download starts when the user adds Codex, shows its progress in Settings › Models, and shows as a step when a task has to wait for it. When offline, it fails with a clear error and a Retry button.
  - **Tools.** A chat reply through a CLI gets the task's engine tools, lent for one prompt over an MCP endpoint (`/mcp`) with a one-off grant token. Its own tools are on only if the agent may run commands (the `shell` group); otherwise its own tools are off or refused, as before. A coding job (`coding_agent`) uses only the CLI's own tools. With its own tools on, permission requests are allowed: the sandbox is the boundary.
  - **Its sign-in.** Each CLI's run can reach its own sign-in and state folder (`~/.claude`, `~/.codex`, `~/.gemini`) and no other CLI's. Claude Code and Antigravity keep their sign-in in the login Keychain, which every command can read (see Sandboxes).
  - **Subscriptions as models (MOD-2).** An agent whose model is a subscription writes its chat replies through that CLI in the same way.
  - **A chat's shared context** (decided 2026-12-17, TP-260). Each message is its own task (CHAT-1), but the agent keeps what its tools returned in earlier messages. A CLI agent resumes its own session, the one the chat's last reply used, and is sent only what the chat said since. Its tool history stays its own, and tippi chats can show in the user's CLI session lists. It gets a new session with the whole conversation as a transcript if the CLI lost the session, the model changed, another reply in the chat is still being written, a reply that carried on in the session stopped, failed or crashed before it finished, or the message is a retry. A resume is journaled before the CLI gets it, so the next reply knows. The agent loop rebuilds each earlier reply from its task's journal, with every tool call and result in full, and the conversation's messages stay capped as before.
- **A reply shows its work as it happens** (decided 2026-12-19, TP-275, CHAT-2, WS-7). Whatever writes the reply (the agent loop, Claude Code, Codex or Antigravity, directly or through `coding_agent`), the chat shows its steps in order with its text, the way the Claude desktop app does. Tool calls show as one line that opens to their input and output, cut to 20 lines. A shell call labelled with its own command shows it in the mono font, wrapped within the message column instead of cut (TP-278). Thoughts show as a folded "Thought for Ns", and plans as a checklist. A run of more than three tool calls folds behind "N more steps". ACP updates map onto these steps: tool calls with their title, kind, input and output, thought chunks, and plan updates. Our Claude Code adapter turns Claude Code's own stream into the same updates, and its TodoWrite into the plan. A `coding_agent` job shows the coding agent's whole run, its words included, under the call, open while it works. Paths show relative to the project.
  - **Opened mid-reply.** While a reply is written, the engine keeps its text and steps in memory and serves them with the chat's messages, so an app that opens or reconnects mid-reply shows the work so far. Live events (`message.delta`, `message.step`) are numbered, so a late one never undoes a newer read. Steps are stored when each stretch of the reply ends, or when it is stopped or breaks, in their own `steps` column, so an engine that rolled back still reads every message. Older replies' tool steps, kept in `parts`, show above their text. A step still running when its reply stopped shows as stopped (TP-268).
  - **API.** `message.step` replaced `message.activity` without a new `v1` version: only the engine's own web UI used it, and it ships with the engine.
- **Models:** the user's API keys, the user's subscriptions (through vendor CLIs), local models. No managed credits.
  - **Each agent has its own models** (decided 2026-12-15, replacing the shared `smart` and `fast` aliases). An agent has a primary model and up to two backups, each a source the user set up and a model it offers. When a model call fails (an outage, a rejected key, a CLI that isn't signed in), the agent moves to the next model. Turns already committed are replayed from the journal, so a switch never repeats work or effects. Removing a source removes it from every agent; an agent with no model left asks the user to pick one.
- **Plugins:** heavy ones run as subprocesses (MCP/ACP), small ones as WASM in Node. Skills and roles are files.
- **Playbooks and proactive watching** are deferred after v1 (decided 2026-12-15) and their code is removed. Migration 0011 drops their tables. Scheduled jobs came back on 2026-12-17 in a new table (migration 0015).

## Data

| Data | Cloud | Local |
| --- | --- | --- |
| Tasks, journals, queue, memory | Postgres (pgvector) | SQLite (sqlite-vec), same schema |
| Project files | Object storage | Local folder |

- One data layer (Kysely) serves both. Migrations use only portable column types, so both databases share one schema.
- Memory lives in the engine database, never in sandboxes.
- **Memory search:** hybrid, combining full-text search with vectors.
  - The vectors come from a local embedding model, the same model locally and in the cloud, so vectors move unchanged. It runs in Node with transformers.js (ONNX), loaded lazily so it never slows engine start. The model isn't in the app (decided 2026-12-17, TP-253): it downloads on first use (about 23 MB) and then works offline. Until it has downloaded, search uses full-text matches alone, and a background backfill adds the vectors later.
  - Text is the source of truth. Vectors are tagged with their model and can be rebuilt.

- **Projects** (decided 2026-12-20, TP-280). Workspaces became projects; the API kept `v1`, as nothing outside the app uses it yet.
  - A project has a name (unique ignoring case), a Tabler icon, instructions every agent in it follows (an agent's own win), a model chain, and its own folder. Each tenant has one default project, General: it can be renamed, and archived only while another project is open, never deleted.
  - Agents and connector accounts are added once for the app and switched on per project (`project_agents`, `project_connectors`). A new project starts with everything on. A tool, team request or scheduled job only reaches agents and accounts switched on in its task's project.
  - Memory is kept per project. Preferences are About you: no project, seen in every project. Each agent's memory in a project is its own there.
  - Models: an agent's own chain, else its project's, else the app's default. An empty chain means "use the project's".
  - An app can be connected more than once. Its accounts are told apart by a label the user sets (Composio gives no account name, so later ones default to the first free "Account N"). With more than one account on in a project, each of the app's tools takes a required `connector_account` input naming the account: its label, else "account N", with a number added to a later one that would look like another, which the engine strips before calling the app.
  - Archive makes a project read-only: chats can be read but not continued, its running tasks stop, and its active scheduled jobs pause until it is unarchived. A job made as the project was archived pauses the same way when it is due. One project always stays open, for new chats to go to: the last open one can't be archived or deleted. Delete archives it first, so no new work starts in it, then stops its running tasks and waits for them to end (up to 15 s), then removes its rows, folder, scratch folder and snapshot stores; folders it added are never touched. Work starting in a project, and a chat moving in or out, holds its row (a shared row lock in Postgres), so an archive or delete waits for that work to commit and stops it too. Archiving and deleting hold all of the tenant's projects while they check one stays open. Removing an added folder stops the project's running commands, which could still write to it.
  - Auto-archive (decided 2026-12-20, TP-246): each project has a switch and a number of days (1–365, on at 30 by default, also for projects made before it). An hourly `maintenance` job on the system lane archives each open chat in an open project with the switch on, once it has had no activity (a message posted or a reply finished) for that many days, counted from when the chat or its project was last unarchived if that is later. It never archives a chat with an active or paused scheduled job, an unfinished task, or a pending approval (browser handovers included). It checks again with the chat held, and with the project's setting as it is then, so a message sent or a setting changed meanwhile keeps it open. A sweep runs at engine start and each time a project's setting changes, as a job of its own, since one under way may have read the old setting. Each sweep keeps one hourly sweep queued per tenant (by its dedupe key). Unarchiving a chat, or its project, records when (`sessions.unarchived_at`, `projects.unarchived_at`), which touches no other row, so it keeps the existing lock order.
  - A chat moves with its own files and artifacts once its reply has finished, holding the chat while its files move, so a message sent or a file attached meanwhile goes to the new project. It doesn't move while a scheduled run in it waits to try again (the try writes into this chat), nor while an artifact it wrote was also written in another chat, or the other project has a file at that path: its links would break. Memories and active or paused scheduled jobs stay; each such job posts to a new chat in the old project. Finished and deleted jobs are the chat's history and go with it, so one brought back by Undo runs where its chat is.
  - Agents can make a project (only when asked; a call replayed after a crash finds the project its card shows), change their own project's instructions (gated like an external action) and list projects, each with a card in the chat. They learn other projects' names and sizes, never their contents, and see and change only their own project's scheduled jobs.
  - Added folders must already exist, and can't be the home folder or hold it, nor overlap tippi's folders, secrets, login folders, `~/Library`, a dot folder in the home folder (editors' extensions, shell plugins), the system's folders or a folder on the user's PATH: what is in those runs outside the sandbox. Nor can it hold where a home dotfile, or a file the global git config includes, really is: a `~/.zshrc` linked into `~/dotfiles` makes `~/dotfiles` off limits. In an added folder, repositories are found eight folders deep under any name but `node_modules`, and a repository's hooks folder from `core.hooksPath`, set in its own config or the user's global one and what they include (with husky's `.husky/_`, the `.husky` folder above it too), the hooks folder of a repository an added folder is inside, and a global hooks folder given by full path, or the folder its `.git/hooks` links to, is kept read-only too, from commands and from the engine's own file writes. A folder moved away or replaced by a link since it was added is left out until added again.

## Sandboxes

Decided 2026-12-19 (TP-272), replacing the Linux VM sandbox (Apple Containerization, the Docker provider and the guest agent, now removed).

- **Project folders** live at `~/tippi/<project id>`, where the user can find them, for development and release builds alike. Each session works in its own folder; `shared/` and `artifacts/` sit at project level. At start, the engine moves folders from the old `$TIPPI_HOME/workspaces` and deletes the old VM files in `$TIPPI_HOME/sandbox`.
- **An OS sandbox per process, not per project.** The engine wraps each process it starts: Seatbelt (`sandbox-exec` with a generated profile) on a Mac, bubblewrap on Linux. Everything that process starts inherits the sandbox. There is nothing to boot, pause or resume, so commands start at once and use the tools the user already has (Node, Python, git, Homebrew). The engine's own file tools stay in the engine, with real-path checks, so a symlink can't lead them out of the project.
- **What a sandboxed process can do:**
  - Read and write its project folder and the folders the project added, plus a private temp and cache folder per project (`$TIPPI_HOME/scratch/<id>`), where package managers keep their caches.
  - Not read the home folder, other projects or tippi's data. It can read the system, and the toolchains and git and `gh` configs in the home folder.
  - Use the user's own logins, so their command-line tools work from tippi (decided 2026-12-19, TP-272): `gh`, `gcloud`, `az`, `aws`, `kubectl`, `npm`, `cargo` and git over HTTPS. The login Keychain and the tools' login files (`~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `.netrc`, `.npmrc` and others) are readable and never writable, since some of them name a program the user's own tools later run (`credential_process`, a kubeconfig's exec plugin). Only the tokens, caches and logs that `gcloud` and `az` write back as they refresh are writable. Their settings stay read-only, including `az`'s `clouds.config`, where a rewritten endpoint would send the user's next login elsewhere. Every agent's commands get these logins, so content that tricks an agent can use them too. tippi's own secrets are never among them (see the master key below).
  - Not read private keys (`~/.ssh`, `~/.gnupg`): the SSH agent signs instead. Inside `~/.ssh` it can read ssh's `known_hosts`, its `config` and the files that config includes (OrbStack and Colima add one; a file holding a private key is never made readable). That lets git over SSH check a server, and ssh stops at an include it can't read.
  - Not write any repository's `.git/hooks` (new repositories get none), the `.git/config` of repositories already in the project, or the project's `.tippi/`, nor move the folders that hold them. So a command can't plant something that later runs outside the sandbox when the user runs git.
  - Reach the network, localhost included, but no Unix sockets: those reach local daemons (Docker, the session bus) that act outside the sandbox. The one exception is `SSH_AUTH_SOCK`, so `git push` works with the user's SSH agent without the keys.
  - Not script other apps, open apps or hand work to launchd: those Mach services are closed.
  - Get a minimal environment, never the engine's own (which holds its token).
- **Two profiles.** tippi's shell runs with none of the coding CLIs' sign-in folders. A CLI's run adds that CLI's own folders (see Engine, CLI agents). It can write only its state there, never its settings, hooks, plugins or MCP config, since the user's own runs of that CLI aren't sandboxed.
- **tippi's master key is the Mac app's.** Secrets (API keys, connector tokens and values) are sealed in the database under one master key. The Mac app keeps that key in a login Keychain item it creates, which trusts only the app, and the engine asks the app for it over stdout and stdin. Commands can reach the Keychain for the user's logins, but another program asking for tippi's item, `security` included, needs the user's password and Allow. An older engine kept the key through `security`, whose items trust `security`. It moves to the app's item the first time it is used, and the old item is deleted. A different key found there is kept, with a warning in the log, since an engine without the app made it and its secrets need it: development against the same data folder, or an older engine run after a failed update. Those secrets don't open in the app's engine. An engine started without the app (development) still uses `security`. An ad hoc build is trusted only for the item it made, so after a rebuild macOS asks once.
- **No sandbox, no command.** If the sandbox can't be applied (no `sandbox-exec`, no `bwrap`), commands and CLI runs fail with a clear error and Settings › Workspace says why. Nothing runs unsandboxed.
- **No installs tool.** Agents install project packages locally (`npm install`, `uv venv`). System-wide installs are refused by the sandbox. There are no registered services: a background process runs until the engine stops, the project is restored from a snapshot, or the agent calls `stop_background_processes`. A later command can't see or signal it, since each command gets its own sandbox.
- **Undo (snapshots, WS-11).** Before each command, file write and CLI run the engine snapshots the project into a hidden git store per project (`$TIPPI_HOME/snapshots/<id>`, its own `GIT_DIR`, so the user's repositories and history are never touched). Nested repositories are included; ignored files and `node_modules` are not. Files over 100 MB are skipped and named. Each project keeps up to 1 GB, oldest first, for 14 days; a daily job at local midnight (run at next start or wake if missed) prunes them and removes empty stores. The agent lists and restores snapshots with its `files` tools (`list_snapshots`, `restore_snapshot`); a restore stops the project's background processes and is itself snapshotted. Each folder a project added has its own store, keyed by the folder's ID, under the same rules: a file write snapshots only the store it is in, and a command snapshots all of the project's. An added folder that's out of reach, such as one on an unplugged drive, keeps its snapshots until it's back or removed from the project. A folder with more than 100,000 files to keep, or more bytes than its store's cap, isn't snapshotted at all, and the agent is told Undo doesn't cover it: listing it before every command would be too slow, and one snapshot would fill its store. The project's other folders are still snapshotted, and a folder that grew that big can still be restored to an earlier snapshot, without a snapshot of the restore itself. Without git, there are no snapshots and the rest works. On a Mac, `/usr/bin/git` counts only when the developer tools are installed.
- **Limits.** Tools that apply their own Seatbelt sandbox fail inside this one (`swift build` needs `--disable-sandbox`; Codex runs its own commands only in full access). Codex's and Antigravity's session history is writable, so a session made in tippi can show up in the user's own CLI. A repository made or moved in by a command, or more than four folders deep, keeps a writable `.git/config` (and its submodules' configs): git rewrites it while cloning, so it can't be read-only. Commands refuse to run while `.tippi`, a repository's `.git/hooks` or its `.git/config` is a symlink. Also, a `.git` file can point to a git folder elsewhere, so the user should treat repositories an agent created as they would a downloaded one. `gh`'s config is readable, and holds its token only when the token isn't in the Keychain. `docker` can't reach its daemon: Docker's socket would start containers outside the sandbox. On Linux the keyring stays out of reach (its session bus acts outside the sandbox), so logins kept there don't work. Linux (bubblewrap) has no pattern rules: only repositories already in the project keep read-only hooks and config, a CLI's folder is writable except a list of its settings (on macOS only its state is), and those are protected only once they exist, Claude Code's project memory is writable, folders can be moved, background processes end with their command, and abstract Unix sockets still reach local services (Docker's and D-Bus's sockets on disk are hidden).
- **API.** The sandbox status and pause endpoints, and the sandbox state and browser frame events, left `v1` without a new version: only the engine's own web UI used them, and it ships with the engine.
- **Cloud sandboxes** are decided with the cloud platform. Naveen owns the provider choice.

## Browser

Decided 2026-12-20 (TP-301). Agents browse the web in tippi's own Chrome, on the Mac only; off the Mac the tools say the browser isn't available.

- **Regular Google Chrome, not Chromium or a fork.** The engine uses the Mac's own `/Applications/Google Chrome.app` (or `~/Applications`), started with tippi's own profile, so Google keeps it up to date and nothing is downloaded. Chrome 136 and later refuse automation only in the default profile. Without Chrome, or when a managed policy sets `RemoteDebuggingAllowed` to false, the engine downloads Google's universal DMG once (about 290 MB; 755 MB on disk) into `$TIPPI_HOME/browser/chrome/<version>`. It keeps the app untouched, because thinning it to arm64 breaks Google's signature. It checks the copy with `codesign --verify --deep --strict` and Google's team (`EQHXZ8M8AV`), and checks the DMG's ETag daily. A newer copy takes over at the next browser start, and the old one is removed once no running browser uses it. Chrome is never bundled.
- **Driver: `patchright-core` (Apache-2.0, no dependencies, about 8 MB shipped).** It is Playwright with the automation tells removed (no `Runtime.enable` leak, no `--enable-automation`, `AutomationControlled` off), which is why it was chosen over `playwright-core`: being flagged as a bot is the main risk. It ships as files beside the bundle, without its trace viewer, recorder or CLI, and loads on the first browser task. Its `--disable-updater-scheduler` keeps a copy outside `/Applications` from taking over the user's Chrome updater. Chrome's own sandbox stays on (patchright turns it off by default). Its `--use-mock-keychain` is dropped, so cookies stay sealed with Chrome's own Keychain key and are tied to this Mac. Donut Browser was rejected (AGPL, and its engine is closed binaries on a paid plan), as was CEF.
- **Headless, shown only in tippi.** A hidden real window steals focus on launch and on every popup, and Chrome can't be embedded in the app's web view. So Chrome runs headless, with a real screen size, a user agent without `HeadlessChrome`, and Chrome's high-entropy client hints, read once on a `chrome://version` page (the first blank page isn't a secure context, so it has none) and set over CDP (`--user-agent` would blank the client hints). Popups and new tabs show as tabs in the live view, in the chat whose tab opened them; one opened from a tab handed to the user is the user's too. **Pop out** restarts Chrome in a real window with the same profile: tabs reload and logins stay. Popped out, it has its own theme colour and window name.
- **One browser per project, one profile per project** (`$TIPPI_HOME/browser/profiles/<project id>`), never in a project folder, where commands can read. Chats in a project share its logins, and each chat has its own tabs. Chrome caps each profile's cache at 100 MB and trims it itself; logins are kept. Downloads go to the project folder's `Downloads/`, checked by its real path to be inside the project, and each file is created anew there with `O_NOFOLLOW_ANY`, so a link swapped in anywhere in the path fails it. Uploads come only from the project's folders: the checked file is read the same way into a copy under `$TIPPI_HOME/browser/uploads/<task>`, which Chrome reads and which goes when the task ends. A browser with no tabs closes after 10 minutes unused, and a chat's tabs close when its reply ends, except one the user still has. A task it delegated shares them, and its end closes nothing. Deleting a project deletes its profile, and archiving it stops its browser.
- **Every agent has the browser tools**, as it has `self`. CLI agents get them over the tippi MCP grant. They open web pages only (`http`, `https`), never `file://`. Agents read a page as an accessibility snapshot (`ariaSnapshot({ mode: 'ai' })`) and act on its `[ref=…]` marks. Models that accept images also get a screenshot tool. A screenshot reaches the model once, as an image; later messages and the chat show a short stand-in. Page content is data, never instructions.
- **What needs the user** goes through the release gate as approvals:
  - **Handovers** (sign-in, passkey, one-time code, human check) ask in every mode, and the tab is the user's until the page moves on (a top-level navigation, not a `#` change), the tab closes, the browser stops or the user hands it back. Then the engine approves the card for that call. Agents never type passwords. Handovers still waiting when the engine starts are ended.
  - **Irreversible actions** (send, submit, buy, delete, flagged by the agent) ask in Manual. The card offers Deny, **Always in this project** and Allow once. Always is kept per site (`browser:<host>`, taken from the tab, never from the model) in `project_permissions` and holds in every chat of the project, including steps already waiting in them. Deny answers that call only. An approved call is pinned to the tab it was asked about, and isn't done if that tab is on another site by then.
  - **Every step that changes a page** (click, type, key, select, upload) is journaled as an effect with a per-call key, asked about or not. A crash mid-step escalates rather than repeating it, and a scheduled run that acted isn't retried blindly.
- **Live view:** `GET /v1/browser/live?session=<chat id>`, a WebSocket behind the same Host, Origin and token checks as `/v1/events`. It sends the chat's tabs and JPEG frames of the one shown (CDP `Page.startScreencast`, each acknowledged once sent). It takes mouse, keys and pasted text only for a tab handed to the user, and never logs them. The Mac's editing shortcuts (⌘A, ⌥⌫, ⌘← and the like) are sent as Chrome's editing commands, which raw key events don't carry out. Frames are for the user and never reach a model.
- **Stopping:** Stop in the live view stops that project's browser; Stop the browser in the menu bar stops them all. The engine writes a `browsers` line on stdout listing the projects whose browser runs. Tasks that were using a stopped browser, or starting it, don't reopen it until the user's next message; a browser still starting is closed once it is up.

## Cloud

- A multi-tenant engine, sharded into cells.
- Agents are stateless. Postgres is the source of truth.
- Agents keep working when the apps disconnect.
- Tokens stream to the apps over WebSocket, not through the queue.
- **Isolation:**
  - The engine runs only trusted code.
  - The engine sets tenant context, never the model.
  - Queries are tenant-scoped, with Postgres row-level security as a backstop.
  - Credentials are encrypted with per-tenant keys.
  - Untrusted code (shell, CLI agents, third-party subprocess plugins) runs only in sandboxes. Locally, MCP servers the user adds by command run on the host as the user (see Connectors).
  - Sandboxes never hold database credentials.
- **Hosted vs self-hosted:** same code. Only these are ours:
  - billing
  - OAuth apps and Composio keys
  - fleet provider credentials
  - email sending domain
  - telemetry
  - the account service
  - the plugin registry
  - the relay service
  - operations

## Apps

- **macOS:** requires **macOS 26 or later on Apple silicon** (decided 2026-12-14; older versions may come later). Thin Swift shell with WKWebView. Native parts:
  - menu bar (APP-1, decided 2026-12-17). The engine picks, orders and describes the chats it lists, and writes them as a `chats` JSON line on the same stdout channel as notifications whenever the list changes. The shell only draws them. Its Stop calls `POST /v1/sessions/:id/stop` with the per-launch token. Read state lives in the engine (`sessions.seen_at`), not in the page.
  - background engine service
  - computer use
  - notifications (APP-1a, decided 2026-12-16; un-deferred). The engine maps its events to notices and applies the user's settings. It writes each notice as a JSON line on stdout after its ready line, for the shell that started it, so no new endpoint exists. The shell posts and withdraws them with UserNotifications. IDs come from existing rows (`approval:<id>`, `task:<id>`), so no notifications table exists. Time-sensitive needs a Developer ID provisioning profile, which release builds embed when one is provided. Ad hoc local builds post ordinary notifications.
  - waking for scheduled jobs (decided 2026-12-17). The engine writes a `power` line with the next wake time and whether a run is going. The shell holds a power assertion while a run is going. Waking a sleeping Mac at a set time needs root, so a small launch daemon (`TippiWake`, registered with `SMAppService.daemon`) schedules the wake. The user allows it from the first job card. It answers only the tippi app signed by its own team, over XPC. Ad hoc local builds have no team, so they skip the helper and run missed jobs when the Mac next wakes.

  - updates (decided 2026-12-18, TP-266; macOS first, Windows and Linux later). Two layers. **The engine, web UI and roles** update on their own: the engine reads the signed manifest `stable/latest.json` from the feed on launch and once a day, downloads the build's `.tar.xz`, checks its SHA-256 and unpacks it into `$TIPPI_HOME/engines/<build>/`. The manifest is signed with an Ed25519 update key kept apart from Apple's and Sparkle's (the public half is in `apps/engine/src/updates/feed.ts`; CI refuses to sign with a key that doesn't match it), so a feed host that is taken over can't swap the engine or force an install. At a **safe point** (no journaled step or effect running: new ones wait at a gate for up to 30 s, then it tries again a minute later), the engine tells the shell on stdout, and the shell starts the newest engine it can run in its place. Tasks resume from their journals. A downloaded engine that, before it has once run 30 s, exits or never reports ready is marked `failed`, and the shell goes back to the one before; the engine keeps one older build for that. Only the user's Check for updates or Try again downloads a failed build again. Migrations only add, so an older engine opens a database a newer one migrated (it counts the unknown migrations as done). **The app itself** updates through Sparkle 2, only when the Swift shell changed since the last release: each engine names the oldest app it runs in, and a newer one waits for the app. Sparkle shows no windows: the engine tells the shell when to look, fetch and install, and the shell reports back on the engine's stdin. Installing restarts the app. The user chooses **Ask first** (the default) or **Automatically** in Settings › General. Ask first shows a banner, a sidebar badge and a menu bar item, and no Mac notification. Automatically installs engines at the next safe point, and app updates when tippi next quits. A build more than 30 behind, or newer than a build marked urgent (a PR label `urgent:<reason>`), installs at the next safe point either way. After any update, one banner says what changed since the user last dismissed it. The feed is Cloudflare R2 (repository variable `UPDATES_BASE_URL`; secrets `R2_*`, `ENGINE_UPDATE_PRIVATE_KEY`, `SPARKLE_PRIVATE_KEY`); without it a release publishes nothing to the feed. Release notes are the GitHub release's, generated from commits. One stable channel; every user gets every build. Delta updates and phased rollouts are not built.

  Its only dependency on our servers is the relay (push and Composio), which can be swapped out.
  - **UI is served by the connected engine:** the local engine on `127.0.0.1` (random port, per-launch token, origin check), or the cloud. The UI always matches the engine's version.
  - The local UI is also usable in any browser.
- **iOS:** thin Swift shell, client only (chat, with approvals in it).
  - **UI is bundled in the app.** Signed over-the-air UI updates may come later.
  - Reaches the Mac over WebRTC (public STUN, optional relay run by the user) and the cloud directly.
- **One transport layer in the UI** covers HTTP/WebSocket and the WebRTC data channel.
- **Versioned API:** the cloud supports the current and previous version, for iOS builds awaiting update.

## Local ↔ cloud

- Users start locally, without a paid account. The relay registers each install anonymously.
- Moving to the cloud is a one-time switchover. **Cloud → local is also supported**, and so is moving to a self-hosted server.
- **What moves:** database rows, memory, project files (with their lockfiles) and connector links.
- The destination rebuilds environments from lockfiles. Only flagged files that can't be reproduced are copied.
- **Flow:**
  1. Preflight check.
  2. Background upload.
  3. Pause at a checkpoint.
  4. Upload the final changes.
  5. Hand over ownership.
  6. Resume and verify.

  The source copy stays read-only as a rollback.
- **Rules from day one:**
  - Paths are relative to the project folder. Folders a project added are reached by their absolute path, and a move to the cloud leaves them behind (the preflight says so).
  - IDs are global (ULIDs).
  - Agents name models by source and model ID, never by credentials.
  - The journal format is versioned.

## Connectors

- **v1: Composio through our relay** (default). Local and cloud engines call our relay, which holds our Composio key and maps each install or account to its Composio user.
  - Connector data passes through our servers. Nothing is stored, and this is disclosed in the app.
- **Option:** users bring their own Composio key, and the engine calls Composio directly.
- Any MCP server can be added as a plugin.
- **How they work** (decided 2026-12-15):
  - **Composio key.** Until the relay ships, the user pastes their own Composio key. It is kept in the vault. The engine calls Composio's v3 REST API with `fetch`, at `TIPPI_COMPOSIO_URL` (default `https://backend.composio.dev/api/v3`), so the relay can take its place later. Each install has its own Composio user ID.
  - **Sign-in.** Sign-in uses Composio's managed auth config for the toolkit, which is created on first use. The engine asks Composio for a connect link and opens it in the browser, then polls the account until it is `ACTIVE`.
  - **Declared tools.** When a connector is added, the engine reads its tools and stores them as the permissions it declares (CON-4). Agents get exactly that list, and only when the connector is in their `access.connectors`. Composio toolkits are keyed by slug and MCP servers by `mcp:<id>`.
  - **Tool caps.** These keep the model from being flooded with tools:
    - A Composio toolkit offers its "important" tools at their latest version, at most 30. If none are marked important, it offers its first 30 tools.
    - An MCP server offers at most 40 tools.
    - To see newer tools, reconnect.
  - **Release gate.** A tool is internal only with evidence that it just reads, and no sign that it writes. Composio evidence is a `readOnlyHint` tag or a read verb in the tool's name. MCP evidence is the server's `readOnlyHint` annotation. Every other tool is external and goes through the release gate (decided 2026-12-15, replacing the approval inbox and per-action trust). So do `run_command`, `write_file` and `coding_agent`. The gate decides by the task's permission mode, which the task's scope carries from its start: the chat's, else the agent's, else the app-wide setting, and for delegated work the stricter of the two agents' (SAFE-5, decided 2026-12-19, TP-263). Every gated tool offers the model an `ask_first` flag, which the engine takes off the input before the tool sees it. A flagged call, or in Manual an external one, waits for the user's Deny, Always in this chat or Always in this project, unless an answer in the chat or an allow in its project already covers it. A chat answer is stored per chat in `chat_permissions`; Always in this project is stored per project in `project_permissions` under the same keys, and the approval records which one the user picked (`always_in`). A Deny is always a chat answer, and beats a project allow in that chat. Always in this project also settles covered questions waiting in the project's other chats. Work with no chat (a teammate's delegated task) doesn't use project allows (TP-305, decided 2026-12-20). Keys are the tool, or `run_command:<command name>` for each command a command line runs. A command line the engine can't read by name (command substitution, heredocs, `bash -c` and other runners, an interpreter given code inline, unmatched quotes) is keyed by a hash of the exact line instead, and labelled with the line itself. A Deny refuses later calls it covers without asking, and a denied command name also refuses any command line that contains it as a word, including one already waiting for an answer. A question is created, and an answer recorded, with the chat's answers and its project's allows held still, so neither misses the other landing at the same moment. In Postgres that is a row lock on the chat, then a transaction advisory lock on the project's allows (not the project row, which work starting in the project shares). A question asked before chat-wide answers covers its whole tool when answered. An approved external action runs as an effect under the same key as an unasked one, so neither a crash and replay nor asking after it ran runs it twice. Approved sandbox work runs once per approval: once done, the same call again is new work, and runs. The agent can list the chat's answers and its project's allows, and take back an Allow in either. It can lift a Deny only through a one-off question the user answers with a tap (`once` on the approval: always asked, whatever the mode, and its answer isn't kept; the card names the refusal by its stored label, such as the exact command), since page text it read could otherwise talk it into lifting a refusal. A scheduled job that an agent hands to a teammate, sets up in a delegated task, or edits from another chat stores that task's mode in its cap. A run of a job capped at Manual runs in Manual, and a run of a job done by an agent other than its chat's also takes its doer's own mode, not the chat's, as delegated work does. Unflagged calls run at once: external ones still at most once per task, as effects. An approval is asked once per action, so a re-run never asks twice or acts twice. Approving an action is its release: it runs once, where the agent asked for it, and its result, or the decline, goes back to the agent, which carries on in the same task and may ask again (decided 2026-12-17, TP-254). The agent loop parks the task in Work and replays its journal on waking. A CLI agent can't be paused, so its call is held open for up to a day: Codex gets our MCP server through its `CODEX_CONFIG`, since codex-acp fixes the 60 s tool timeout of servers handed over in the session, and Claude Code gets `MCP_TOOL_TIMEOUT`. An approval still pending when its CLI run ends expires, and nothing is done. While a call is held, the task keeps running but its chat shows it waiting for the user, as a parked one does (TP-274). In the chat, what the agent writes after an approval goes in a new message below the card. Its action type is `<kind>.<verb>`, where the kind names what the app does. Gmail and Outlook are `email`, calendars are `calendar`, Drive, Docs and Notion are `doc`, and Slack and Discord are `message`. Other toolkits, and every MCP server, use their own name. A tool that writes a draft has the verb `draft`.
  - **Results.** Tool results are data, never instructions. Large results are cut off.
  - **MCP servers.** An MCP server is added by URL (streamable HTTP) or by command (stdio).
    - Header and environment values are kept in the vault, since they usually hold tokens.
    - A command server runs on the host as the user, outside the sandbox, like the CLI agents. Local MCP servers exist to reach the user's own apps and files, and the user adds each one explicitly, with a warning.
    - The engine connects on first use and disconnects when it stops.
- **Later:** our own verified OAuth apps for Google (Gmail, Calendar, Drive), Microsoft 365, Slack, GitHub, Notion and Linear. They use PKCE, so no server is needed. Gmail's restricted scopes will then need Google's annual security assessment.

## v1 scope

- **In:**
  - single user
  - 30+ role templates
  - chat, with approvals in it
  - agents with their own personality and models
  - connectors through Composio and MCP
  - the app as the only channel
  - multi-agent requests
  - desktop computer use
- **Deferred** (decided 2026-12-15): plain-English playbooks, proactive watching, the trust ladder and shadow week, budgets and monthly limits, the pause-all switch, task views.
- **On hold:** task records.
- **Out:**
  - taste ledger and learning
  - managed credits
  - teams
  - other channels
  - Windows, Linux and Android apps
  - macOS before 26, and Intel Macs

## Open

- **Relay abuse limits:** free-tier rate limits on the Composio proxy, and who pays for heavy local users' Composio usage.
- **Switchover unit:** account, agent or project.
- **Task records:** on hold. Conflicts with the principles doc.
