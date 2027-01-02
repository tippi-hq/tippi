# tippi v1: Product Requirements

2026-12-14, updated 2027-01-01 · Naveen Gupta · Status: ready to build

## 0. How to use this document

This PRD says **what** to build and **how it should behave**. Three companion docs are binding:

| Doc | Governs |
| --- | --- |
| `agent-working-principles.md` | How agents think and behave: the task loop, proactivity, approvals, multi-agent |
| `platform-tech-decisions.md` | Architecture, stack and infrastructure |
| `queue-design.md` | Queue and scheduler design |

**If they conflict:** the principles win on agent behaviour, the tech decisions win on technology, and this PRD wins on scope. Anything none of them cover is left to the build.

Requirement IDs (for example `TASK-3`) are for tracking. "Must" means v1. "Should" means v1 if time allows.

### v1 scope (decided 2026-12-15)

v1 is chat with agents:

- **Chat** with streaming replies rendered as Markdown, visible tool activity, stop and retry. The sidebar lists each agent's chats.
- **Agents**, each with its own personality and its own models: a primary and up to two backups (AGT-3). Hiring starts from a role template, which the user edits.
- **Connectors** through Composio and MCP servers.
- **Approvals in the chat:** an action the agent asks about waits for the user's Deny, Always in this chat or Always in this project, in the chat that asked for it. How often agents ask is set by the permission mode, Auto or Manual (SAFE-5).
- **Mac notifications** when an agent needs approval, hits an error or finishes, so the user can leave tippi in the menu bar (APP-1).
- Agents working together, projects and sandboxes, coding agents and memory, as specified below.
- **Scheduled jobs** set up in a chat (JOB-1..6; un-deferred 2026-12-17).

Added 2026-12-22, each with its own milestone (section 10):

- **The relay**, which links a user's devices without an account (RLY-1..9).
- **Phone apps** for iPhone and Android (APP-2).
- **Projects on the user's own server** (CLD-1..7). tippi's hosted cloud comes later.
- **Windows and Linux apps** (APP-4, APP-5).

Deferred after v1, and removed from the code: playbooks (PB-1..6), proactive watching (J6, PRO-1..7), the approval inbox, trust levels and the shadow week, per-agent budgets and monthly limits, the "pause all agents" switch and the task views. Requirements below that cover them are marked *(Deferred after v1.)* The engine still runs every message as a task (TASK-1..6, 10, 11).

---

## 1. Summary

tippi is an open-source alternative to the Claude and ChatGPT desktop apps. It works with any model and the user's own subscription, and it doesn't track them. Its agents work like a good intern:
- they own a job
- they use your tools
- they ask before anything risky
- they keep working while you're away

It runs on your Mac with no account. You can move a project to your own server, so its agents keep working when your computer is off. Our hosted cloud comes later.

## 2. Who it's for (v1)

- **Primary user:** technical founders and builders who want agents doing real work across email, calendar, code, content and finance.
- **One user** per install or account. Teams come later.
- **Requirements:**
  - A computer: an Apple silicon Mac on macOS 26 or later, a PC on Windows 10 (1809 or later) or Windows 11, or a Linux desktop.
  - A phone is optional: iOS 17 or later, or Android 10 or later.
  - At least one model source: an API key, an existing subscription, or a local model.

## 3. Goals

1. **Fast start:** a first agent replies within 5 minutes of install, with no account.
2. **Early wow:** *(deferred after v1)* within an hour of connecting data, the agent delivers a discovery report of 3–5 findings, each with the work already done.
3. **Always working:** background work runs without the app open. Crashes and restarts never lose progress.
4. **Safe by default:** agents start in Manual, where nothing with an external effect happens without the user's approval. The user can let agents work on their own (Auto).
5. **Portable:** move a project to the user's own server without losing its agents, memory or files. Export any project, or everything.
6. **Any model:** API keys, subscriptions and local models.

## 4. Non-goals (v1)

- teams, roles or shared workspaces
- taste ledger and learning; task records are on hold
- managed model credits from us
- channels other than the app (no Slack, email or WhatsApp channels)
- tippi's hosted cloud, and moving a project back from a server
- computer use on Windows, Linux or a server
- editing artifacts inside tippi, and sharing them by link
- voice mode, Live Activities and home screen widgets on the phone
- macOS before 26, and Intel Macs
- our own OAuth apps (v1 uses Composio)
- separate sandboxes for risky operations

## 5. Success metrics

| Metric | Target |
| --- | --- |
| Install to first agent reply | < 5 min |
| Connecting data to the first discovery report | < 60 min |
| Engine ready after launch | < 1 s local, < 2 s cloud |
| First command in the sandbox | < 1 s |
| Crash recovery | Resumes from the last committed step, with zero duplicate external actions |
| Move to the user's server, typical project (< 1 GB) | < 10 min in total |
| Mac idle footprint (shell + engine, no sandbox) | < 300 MB RAM (target to validate) |

---

## 6. Concepts

| Term | Meaning |
| --- | --- |
| **Agent** | A hired worker, defined by a job description, access, authority, a manager (the user) and a budget |
| **Role** | A ready-made agent template (like a theme). 30+ at launch |
| **Project** | One area of work: its own chats, files, memory and instructions, with the agents and connector accounts switched on in it, in its own folder. It is either local or on the user's server |
| **Session** | One conversation or stream of work inside a project, with its own folder |
| **Task** | Any unit of work. Runs Frame → Work → Check → Release |
| **Playbook** | Plain-English recurring work (steps, triggers, checkpoints) that an agent follows |
| **Standing goal** | Something an agent watches for continuously ("no invoice overdue more than 7 days") |
| **Connector** | Access to an outside system (Gmail, GitHub…) |
| **Sandbox** | The OS sandbox every command and coding agent runs in: it can change files only in its project's folders |
| **Approval** | A human decision a task waits on before releasing an external effect |
| **Proactivity ladder** | Per action type: Notice → Suggest → Draft → Do then tell → Do quietly |
| **Artifact** | A file an agent makes as a result for the user, with its versions. Working files aren't artifacts |
| **Scheduled job** | One-time or repeating work that an agent runs in the chat it was set up in |
| **Relay** | The service that links paired devices when they can't reach each other directly. It can't read the messages between them |
| **Pairing** | Linking two of the user's devices with a one-time code. No account needed |

---

## 7. User journeys

Each journey lists its acceptance criteria.

### J1. Install and first run
1. The user downloads the Mac app and opens it. The engine starts in the background, and a menu-bar icon appears.
2. Onboarding asks for one model source: sign in with a subscription (Claude, ChatGPT or Gemini, through Claude Code, Codex or Antigravity; or OpenCode, except on Windows) or with OpenRouter, paste an API key, or pick a detected local model. If the subscription's tool isn't on the computer, tippi installs it first, then opens the sign-in in the browser; the user only sees that tippi is setting up their computer. *(Changed 2026-12-24, TP-339; OpenCode added 2027-01-02, TP-355.)*
3. The user picks one or more roles and names them in one screen. The Chief of Staff and the Software Engineer come picked.
4. Optionally, the user adds a Composio key to connect apps. Skipping is one click.
5. The agents are hired. The first one greets the user and proposes its first useful step.

- No account or sign-up is required.
- Works with the network off (local model) except for connectors and cloud models.
- The whole flow takes under 5 minutes.

### J2. Hire an agent
1. The user picks a role, or starts blank.
2. The role fills in a name and a personality, and the user edits them.
3. The user picks a primary model and up to two backups.

- Every agent starts with every tool: memory, web, files, shell and coding. The user can switch each off. Connectors default from the role. *(Changed 2026-12-22, TP-313: tools no longer differ by role.)*
- Connector permissions are shown like phone app permissions and approved per agent.

### J3. Chat and get work done
1. The user sends a message. Each message is a task, and the conversation is shared context.
2. The reply streams, with visible tool activity (searching, reading email, running code).
3. The user can stop, retry or redirect at any time.
4. If an action needs the user's say, as the permission mode decides, the agent asks for approval in the chat.

- Tool activity shows what the agent is doing.
- Files can be attached to messages.

### J4. Heavy work in the sandbox
1. Mid-chat, the agent needs a shell or a coding agent.
2. It runs at once, sandboxed to the project's folders, without the user doing anything, and its commands show in the chat, each opening to its output once it ends.
3. For coding, the agent hands the work to Claude Code, Codex, Antigravity or OpenCode, using the user's own login, and their progress streams into the chat.
4. If the user doesn't like a change, they ask the agent to undo it.

- The conversation never restarts during the transition.
- Packages installed in the project folder stay there.

### J5. Recurring work
*(Changed 2026-12-22: scheduled jobs replace playbooks, which stay deferred.)*
1. The user says "Every Monday at 9, summarise last week's GitHub activity."
2. The agent asks about anything vague, then creates the job. There is no approval step.
3. A job card in the chat shows what will run, when, and which agent does it.
4. Each run posts its result in that chat.

- After downtime, a missed run executes once, marked late, not once per missed time.
- The user can edit, pause, run now or delete a job from its card or in words.

### J6. Proactive watching *(deferred after v1)*
1. In week 1 (shadow mode), the agent watches and reports what it *would* have done. Nothing executes.
2. The agent proposes standing goals, and the user confirms them.
3. From then on, the agent raises only items that are relevant, actionable, timely and new. Each comes with a draft or a recommendation and shows why it was raised.
4. The user gets a morning digest and an end-of-day digest. Only urgent and important items interrupt, and quiet hours are respected.

- Within an hour of connecting data, a discovery report with 3–5 findings appears. Each finding has evidence from more than one source and work already done.
- The user can move any action type up or down the proactivity ladder.

### J7. Agents working together
1. The writer agent asks the SEO agent for keywords (Ask), assigns the header image to a design agent (Assign), and announces "published" (Announce).
2. The receiving agents accept, decline or negotiate according to their own role and scope.

- Delegated work never gets more permissions than the requester has.
- Disagreements between agents go to the user, with both positions side by side.

### J8. Connect tools
1. The user opens Connectors and picks Gmail.
2. Composio's sign-in flow runs, using our relay by default.
3. The user grants the connector to specific agents.

- The app clearly discloses that connector data passes through our relay without being stored.
- Advanced: the user can paste their own Composio key and bypass the relay.
- Any MCP server can be added, by URL or by importing an MCP JSON config. Ready-made ones come from the tippi Registry (CON-6).

### J9. Phone
*(Changed 2026-12-22: Android from the start, and links to a server.)*
1. The user installs the iPhone or Android app and pairs it with their computer or server by scanning a one-time QR code.
2. The user sees all their chats in one list, starts and continues chats, and approves or denies with a tap.
3. When an agent's browser needs a sign-in, a one-time code or a human check, the user completes it from the phone.

- Works away from home while the computer or server is on, with no account and no open ports.
- With the computer off, chats stay readable, and new messages wait and go out when it is back.
- Notifications carry no content through our servers.

### J10. Move a project to your own server
*(Changed 2026-12-22: the user's own server comes first, and moves go one way.)*
1. The user pairs a Linux server: they run one install command there and enter its code, or give tippi SSH access once.
2. The user picks a project and chooses to move it. tippi shows what moves, its size, and what won't work there.
3. The project's folder and added folders are copied to the server once, and its agents carry on there.

- No tippi account is needed.
- The copies on the user's computer are left as they are.
- Agents and scheduled jobs in that project run with every app closed.

### J11. Recover from failure
1. The Mac crashes or the app is force-quit mid-task.
2. On restart, every task resumes from its last committed step.

- No external action (email sent, payment made) is repeated.
- Any action whose outcome is unknown is checked, or escalated to the user.

---

## 8. Functional requirements

### Tasks and engine
- **TASK-1** Every unit of work is a task with: goal, done-when, trigger, owner, scope, budget, expiry.
- **TASK-2** Tasks run Frame → Work → Check → Release.
  - Task states: Created, Running, Waiting, Done, Failed, Expired, Discarded.
- **TASK-3** Jumping back to an earlier stage is allowed, and recorded with a one-line reason. After 3 jumps back to the same stage, the task escalates to the user.
- **TASK-4** Check is never skipped. Release is never skipped for anything with an external effect.
- **TASK-5** Work can create child tasks and delegated tasks, nested to any depth. A child task never gets more permissions than its parent.
- **TASK-6** Waiting tasks can sleep for minutes or weeks and resume exactly where they stopped. On waking, they re-run Check.
- **TASK-7** Any task can be paused, resumed or killed. A global "pause all agents" switch is deferred after v1.
- **TASK-8** Each stage records what it did and why, in the task's journal. *(The task view is deferred after v1.)*
- **TASK-9** *(Deferred after v1.)* Budgets are checked between stages. Exceeding a budget stops the task and asks the user.
- **TASK-10** Content from connectors, web pages and files is treated as data, never as instructions.
- **TASK-11** Crash-safe: work resumes from the last committed step, with no duplicate side effects.

### Agents and roles
- **AGT-1** Hire, edit, pause and fire agents.
- **AGT-2** Roles are files (shareable and versioned). 30+ ship at launch.
  - These four are built and polished first: **software engineer, inbox manager, content writer, bookkeeper**. Fourteen roles ship in the first build, grouped as Work, Engineering, Growth and Operations, each with a default agent name and an avatar.
- **AGT-3** Each agent has a primary model and up to two backup models, tried in order when one fails.
- **AGT-4** Each agent shows its activity history and usage (tokens, cost, time).

### Chat
- **CHAT-1** One task per message. The conversation is shared context.
- **CHAT-2** Streaming replies, visible tool activity, stop and retry.
- **CHAT-3** File attachments. A reply shows a card for each artifact it made, which opens in the side panel. *(Changed 2026-12-22, TP-310: artifacts preview in the panel, not in the reply.)*
- **CHAT-4** Chats can be archived and unarchived. An archived chat can be read but not continued. Each project archives chats left without activity for a number of days, set in its settings: 30 by default, on in every project. Pinned chats, and chats with scheduled jobs, unfinished work, or a question waiting on the user, are never auto-archived. *(Added 2026-12-20, TP-246. Changed 2027-01-02, #17: pinned chats.)*
- **CHAT-5** The user can assign a chat to another agent at any point, by picking it in the chat or by asking for it in a message. Only the user's own messages can do this, never text in files, pages or tool results. The new agent answers from then on, with its own instructions, model and tools, the conversation so far and the permissions given in the chat. A change made during a reply waits until that reply is complete, approvals included, and the chat takes no new messages until then. The chat shows where it changed hands and who did it, and pointing at a reply shows who wrote it and when. *(Added 2026-12-24, TP-338.)*
- **CHAT-6** Chats can be pinned to the top of their project, latest pin first and with no limit, and stay there when messages arrive. The sidebar shows every pinned chat, then the project's latest others. Archiving a chat unpins it, and moving it keeps the pin. Unpinning it starts its auto-archive days again. *(Added 2027-01-02, #17.)*

### Projects, sandboxes and files
- **WS-1** A project holds chats, files, memory and instructions. Agents and connector accounts are added once for the app and switched on per project. *(Changed 2026-12-20, TP-280: workspaces became projects.)*
- **WS-2** Each project has its own folder, `~/tippi/<project id>`. Each session has its own folder in it, with its artifacts in `artifacts/` there. `shared/` holds project files. *(Changed 2026-12-22, TP-310: artifacts are kept per chat, not per project.)* A project can also add existing folders, which its agents reach by their full path.
- **WS-3** Every command and coding agent runs sandboxed to its project's folders: it can change files only there and can't read the rest of the Mac. Nothing to start or pause. Without a working sandbox, nothing runs.
- **WS-4** The project pane shows the chat's artifacts, the project's browser tabs and a file browser. *(Changed 2026-12-20, TP-304: no terminal tab. The agent's commands and their output show in the chat.)*
- **WS-5** Packages are installed into the project folder (`npm install`, `uv venv`), so they persist with it. *(Changed 2026-12-19, TP-272: no tracked install tool.)*
- **WS-6** *(Removed 2026-12-19, TP-272: no registered services. A background process runs until the app quits.)*
- **WS-7** Coding agents (Claude Code, Codex, Antigravity, OpenCode) run inside the sandbox with their own tools, using the user's own login. Their output streams to the chat.
- **WS-8** Upload and download files. Artifacts are the files an agent makes as a result for the user. *(Changed 2026-12-22, TP-310.)*
  - The user can mark a file the agent missed as an artifact.
  - Each artifact is one entry with a version picker, and each version is its own file.
  - In the Mac app, right-clicking an artifact offers Copy, which puts that version's file on the clipboard. HTML and Word previews are sealed frames: there, it's the name above the preview. *(Added 2026-12-23, TP-319.)*
  - The project page lists every chat's artifacts, with search by name and filters by type, chat and date. The list only points to the files.
  - Artifacts move with their chat. Deleting a chat deletes them, after a warning that counts them and offers to save them elsewhere. An artifact can also be deleted alone, with all its versions.
  - Previews are read-only and open inside the app. HTML runs live, walled off from tippi, with internet access. PowerPoint, iWork, `.heic` and `.doc` files use Quick Look on Mac and iPhone, and open in another app elsewhere.
- **WS-9** tippi's own secrets (connector and model credentials) never enter the sandbox. The user's own command-line logins (Keychain, `gh`, `gcloud`, `az`, `aws` and the like) work in it, read-only. A coding agent's sign-in folder is reachable only in that agent's runs. *(Changed 2026-12-19, TP-272.)*
- **WS-10 (Mac)** Desktop computer use: an agent can drive the user's own browser and apps, after an explicit permission prompt, with a visible "agent is in control" indicator and a stop control.
- **WS-11** Undo: the chat's folder, the project's shared files and each folder the project added are snapshotted before each command, file write and coding agent run. Changes to another chat's folder can't be undone. *(Changed 2026-12-22, TP-315: a snapshot covered the whole project.)* The user asks the agent to put files back. Snapshots are kept for 14 days, up to 1 GB per folder.

- **WS-12** Projects are isolated: an agent in one project can't see another's chats, files or memory, or schedule work there. Only what tippi knows about the user is shared. *(Added 2026-12-22.)*
- **WS-13** A project can be renamed, archived (read-only, its jobs paused), duplicated, exported, imported and deleted. Deleting never touches added folders. A chat can move to another project with its files; its jobs, memories and project approvals stay. *(Added 2026-12-22.)*

### Browser
*(Added 2026-12-22, from decisions of 2026-12-20, TP-301.)*
- **BRW-1** Agents use websites through their own Chrome, in the background, without taking the user's focus. A live view in the chat shows what the agent does, and the user can pop it out into a window or stop it.
- **BRW-2** tippi uses the installed Google Chrome with a separate profile per project. It downloads Chrome only if there is none or a policy blocks it, and says so first, with Cancel and Retry. On Windows it waits for the user's click, then runs Google's installer for that user, and not where a policy would block that Chrome too.
- **BRW-3** Logins last across chats and restarts. A chat's tabs stay open for an hour after its last activity, so logins that a site ends with the tab or the browser last between replies. They never leave the computer or server they were made on, and exports leave them out. *(Changed 2026-12-31, TP-349.)*
- **BRW-4** Sign-ins, passkeys, one-time codes and human checks are handed to the user. The agent takes the tab back when the page moves on, or when the user hands it back. A handover has no timeout and raises an Approval needed notification. The user can take over from a paired phone too, except for passkeys. *(Changed 2026-12-24, TP-334.)*
- **BRW-5** Downloads go to the project folder. Uploads come only from the project's folders.

### Memory
- **MEM-1** Agents remember facts about the user, the business and its people across sessions.
- **MEM-2** The user can view, edit and delete what an agent remembers.
- **MEM-3** Memory search combines keyword and meaning-based search, and works offline.

### Models
- **MOD-1** API keys: Anthropic, OpenAI, Google, OpenRouter, OpenCode Zen, Kimi, DeepSeek and any OpenAI-compatible endpoint. OpenRouter can also be signed in to in the browser.
  - A key is verified before it is saved. When adding one, the user picks the model that new agents start with.
- **MOD-2** Subscriptions through the vendors' own CLIs (Claude Code, Codex, Antigravity, and OpenCode on the Mac and Linux), under each vendor's terms.
- **MOD-3** Local models: Ollama, LM Studio and llama.cpp are detected automatically.
- **MOD-4** Usage and estimated cost per agent and per task.

### Connectors
- **CON-1** v1 connectors run through Composio, via our relay by default:
  - Gmail, Google Calendar, Google Drive
  - Outlook and Microsoft 365 Calendar
  - Slack, GitHub, Notion, Linear
  - plus the wider Composio catalog
  - An app available both ways shows both entries, marked as via Composio or via MCP.
- **CON-2** Option: the user brings their own Composio key, which bypasses the relay.
- **CON-3** Add any MCP server, by URL or by importing an MCP JSON config. It is never sent to the registry. Local servers run inside the project's sandbox. *(Changed 2026-12-22.)*
- **CON-4** Every connector and plugin declares the permissions it uses. Accounts are added once and switched on per project, and an agent's access can be narrowed. The chat's permission mode decides what asks first (SAFE-5); connectors have no Allow, Ask or Off settings of their own. *(Changed 2026-12-22.)*
- **CON-5** The app discloses that relay traffic isn't stored.
- **CON-6** The tippi Registry is an open list of ready-made MCP connectors: a public repo with one small JSON file per connector, published to `cdn.tippi.dev`, so new ones appear without an app update. A connector can ask the user something first, such as an API key or which data centre their account is in, and the answer can decide which address it connects to. The app offers the hosted ones whose sign-in it supports; ones that run on the computer come with the sandbox for local servers. *(Added 2026-12-22, changed 2026-12-28, TP-344.)*
- **CON-7** Every hosted connector in the registry is checked nightly. One that keeps failing is marked "Having problems", and hidden after about 30 days. The user can report a problem without a GitHub account; the report holds nothing personal. *(Added 2026-12-22.)*

### Scheduled jobs
*(Added 2026-12-22, from decisions of 2026-12-17.)*
- **JOB-1** The user sets up one-time and repeating jobs in plain words in a chat. Each job belongs to one agent, and every run posts in that chat.
- **JOB-2** Agents can schedule work for themselves, and for each other when they may ask each other for help. A job needs no approval step, shows who created it, and never has more permissions than its creator.
- **JOB-3** Jobs run with the window closed. tippi wakes a sleeping computer where the system allows it, and the job card says how the job runs.
- **JOB-4** A missed run executes once when the computer is back, or is skipped if the job is set so. A run is skipped while the last one is still going.
- **JOB-5** A job follows the computer's time zone, unless the user names one.
- **JOB-6** A failed run is retried. If it still fails, an Error notification fires and the job stays active. Archiving a chat pauses its jobs.

### Skills
*(Added 2026-12-22.)*
- **SKL-1** Skills use the common `SKILL.md` folder format. Add one from a file, folder, zip, URL, GitHub or ClawHub, or by asking in a chat. A skill with scripts shows a preview before it installs.
- **SKL-2** A skill is app-wide or belongs to one project. The user picks which projects and agents use it, and can turn it off, edit it or remove it.
- **SKL-3** Agents can create and install skills without approval. The skill shows in the chat.
- **SKL-4** tippi shows when a newer version exists, and the user decides. It warns before replacing the user's own edits.
- **SKL-5** A skill's scripts run in the project's sandbox and follow the chat's permission mode.

### Playbooks
- **PB-1** *(Deferred after v1.)* Create a playbook from chat, with clarifying questions, or write one directly.
- **PB-2** *(Deferred after v1.)* Playbooks are plain-English documents with steps, triggers and checkpoints. Each step runs as a child task.
- **PB-3** *(Deferred after v1.)* Triggers: schedule (cron and time zone), connector event, manual.
- **PB-4** *(Deferred after v1.)* Run history with the output of each run. "Run now" is available.
- **PB-5** *(Deferred after v1.)* Missed runs execute once on catch-up.
- **PB-6** *(Deferred after v1.)* Schedules run while the app window is closed (Mac awake), and always in the cloud.

### Proactivity
- **PRO-1** *(Deferred after v1.)* Standing goals per agent, proposed by the agent and confirmed by the user.
- **PRO-2** *(Deferred after v1.)* Shadow mode for an agent's first week: it reports what it would do, and nothing executes.
- **PRO-3** *(Deferred after v1.)* The worth-raising test: raise only what is relevant, actionable, timely and new. Every item shows why it was raised and its evidence.
- **PRO-4** *(Deferred after v1.)* Morning and end-of-day digests, quiet hours, and interruptions only for urgent and important items.
- **PRO-5** *(Deferred after v1.)* Proactivity ladder per action type, adjustable by the user.
- **PRO-6** *(Deferred after v1.)* A discovery report (3–5 findings with work done) within an hour of connecting data.
- **PRO-7** *(Deferred after v1.)* Before presenting any finding, the agent re-checks whether its data has changed. Stale work is never shown as current.

### Multi-agent
- **MA-1** Assign, Ask and Announce between agents.
- **MA-2** A capability directory: what each agent does and which requests it accepts.
- **MA-3** The receiving agent accepts, declines, negotiates or escalates.
- **MA-4** Delegation never widens authority.
- **MA-5** Conflicts go to the user, with both positions side by side.

### Approvals and safety
- **SAFE-1** Approvals happen in the chat that asked for them, in one tap: Deny, Always in this chat, or Always in this project. There is no one-time approval, except on an irreversible browser action's card (BRW, TP-301). A Deny holds for the rest of the chat. Always in this chat holds for the rest of the chat, and Always in this project holds in every chat of the chat's project, including questions already waiting in them; a Deny in a chat still beats it there (TP-305, 2026-12-20). Either answer holds for what the action covers: one connector action or MCP tool (Gmail send doesn't cover Outlook send or Gmail delete), one command name for a command (`rm`), or the tool for file writes and coding jobs. A command line that can't be read by name (one that runs other commands inside it) is answered only for that exact line, and a Deny of a command name also holds wherever that name appears in a later or waiting command. Answers cover tippi's own tools, not a coding CLI's built-in ones, which the project's sandbox holds instead. Questions already waiting that the answer covers are answered with it. After a Deny the agent tries another way. The user reviews answers and takes them back by asking the agent in the chat; there is no screen for it in v1. Taking back an Always just means the agent asks again. Taking back a Deny loosens what the user decided, so the chat asks them to confirm it with one more tap (Allow or Keep refusing), which holds for that one question.
- **SAFE-2** What asks before it runs (decided 2026-12-19, TP-263, replacing "external effects always need approval"):
  - In both modes, any call the agent flags `ask_first`: a connector action, an MCP tool, a command, a file write or a coding job it judges could break something, lose work, cost money, reach people, or can't be undone.
  - In Manual, also the first use in a chat of each connector action or MCP tool that changes something.
  - Commands, file writes and web reads that aren't flagged never ask: the sandbox and undo (WS-11) bound them.
  - With nobody watching, such as a scheduled run, the run waits and an Approval needed notification fires.
- **SAFE-3** *(Deferred after v1.)* Budgets for time, money and compute per agent and per task, with a hard stop.
- **SAFE-4** *(Deferred after v1.)* "Pause all agents" kill switch.
- **SAFE-5** Permission modes, Auto and Manual. Auto: the agent works on its own and asks only when it judges an action risky. Manual: it also asks the first time each connector action or MCP tool is used in a chat. The app-wide default is chosen in onboarding and in Settings → General (Manual by default); an agent and a chat can each set their own. The most specific wins: the chat's, then the agent's, then the app's. A change applies from the next message. Work delegated to another agent runs in the stricter of the two agents' modes.

### Apps
- **APP-1 (Mac):**
  - menu-bar status: a panel with New chat and up to 10 chats, those waiting on the user first, then working, then unread, then the most recent. Each shows its agent, status and current step, opens on click, and can be stopped while working. The icon shows a dot, never a count, while a chat waits on the user. Unread is kept by the engine, so every app agrees.
  - launch at login
  - engine runs with the window closed
  - native notifications (APP-1a)
  - the same UI is available in any browser at a local address protected by a token
- **APP-1a (Notifications):** one framework: agents and the engine raise events, and each goes to every channel the user has on. Channels are the computer's own notifications and phone push (APP-2), which arrives with the phone apps.
  - Event types, each on or off: approval needed (also an agent's question), error, task finished (top-level tasks only, including an agent's own updates). Also scheduled run finished. Suggestions come with their feature.
  - Approvals and errors are time-sensitive, finished tasks normal. The OS Focus settings decide what breaks through. tippi has no quiet hours or digests of its own.
  - Every notification opens its chat at the event. Approvals are answered in the chat, never from the banner.
  - One event, one notification: once resolved (decided, answered, or its chat opened), it is withdrawn.
  - Mac: grouped per chat, delivered while the window is closed, sound on or off, none for the chat on screen. macOS permission is asked after the user's first message, not in onboarding.
- **APP-2 (Phone: iPhone and Android):** *(Changed 2026-12-22.)*
  - Native shells around the same web UI, which the phone loads from the newest engine it is paired with and keeps for offline use. iOS 17 and Android 10 or later. Released straight to the App Store and Google Play, from a separate public repo.
  - One list of chats from every paired computer and server, newest first, with a project filter. The user can start and continue chats and switch projects.
  - When a machine is offline, its chats stay readable, with a note. Messages wait as "Waiting to send" and can be edited or cancelled until then.
  - Approve or deny with a tap. No Face ID step and no app lock. Dictation only.
  - Photos, camera and files can be attached, and other apps can share into a chat. Photos and videos are shrunk on the phone unless the user picks Send original.
  - Browse, open and save project files, and list and preview artifacts.
  - Browser handovers work from the phone, except passkeys and Touch ID. No terminal.
  - Push for the same events as on the computer, with their own switches. The phone stays quiet while the user is active on the computer.
  - The same settings as the computer. Actions tied to the computer say so.
- **APP-3 (Web):** the same UI in the browser for cloud and self-hosted users. How a browser reaches the user's own server is open (section 11).
- **APP-4 (Windows):** Windows 10 (1809 or later) and Windows 11. A thin native shell around the same web UI, with what APP-1 and APP-1a give on the Mac: tray icon, open at login, notifications, waking for jobs where the PC allows it, and updates. *(Added 2026-12-22.)*
  - Commands always run sandboxed. They need one admin approval at setup. If it is refused, commands stay off and tippi says why.
- **APP-5 (Linux):** the same, as one AppImage for every Linux system, from launch. *(Added 2026-12-22.)*
  - On first run, one admin prompt sets up the sandbox and waking for jobs. If it is refused, commands stay off and tippi says why.
  - On a desktop with no tray, the same list sits in the main window.

### Your own server
*(Changed 2026-12-22: the user's own server first. tippi's hosted cloud, with accounts, comes later.)*
- **CLD-1** No tippi account is needed for local use, phones or the user's own server. Only the later hosted cloud needs one.
- **CLD-2** A project is either local or on a server. On a server, its chats, agents and jobs run there with every app closed, and the desktop app is a client for it.
- **CLD-3** Self-hosting:
  - one install command, or SSH access used once and then forgotten
  - any Linux server with systemd, on x86-64 or ARM64; Ubuntu and Debian are the tested ones
  - one server holds many projects, and the user can connect several servers
  - the engine there updates itself
- **CLD-4** Several computers and phones can pair with one server. Unpairing a server deletes everything tippi stored on it, after a confirm step.
- **CLD-5** Logins and keys for a server project are sent to the server once and stored encrypted there, with the unlock key, so they work with the user's computer off. Anyone with root there could reach them, so the server must be trusted. The sandbox never sees them.
- **CLD-6** Each project is sandboxed, with the same undo rules as on the Mac. The browser runs on the server, and the user signs in through the live view. Computer use isn't available.
- **CLD-7** When the server can't be reached, its projects show as offline, their chats stay readable, and an Error notification says how to fix it.

### Moving a project to a server
*(Changed 2026-12-22: one way, from local to the user's server.)*
- **MOVE-1** A local project can move to a server, not back.
- **MOVE-2** A preflight check shows what moves, its size, and what won't work at the destination.
- **MOVE-3** The project folder and its added folders are copied to the server once.
- **MOVE-4** The copies on the user's computer are left as they are.
- **MOVE-5** The project's agents, skills and memory move with it, with its chats and jobs. Later changes to agents and skills on the computer don't reach the server. What tippi knows about the user stays in sync.

### Relay
*(Changed 2026-12-22.)*
- **RLY-1** The relay links the user's paired devices without an account. It is open source, and anyone can host their own.
- **RLY-2** Push notifications carry no content. They always go through our hosted relay, which holds the push keys.
- **RLY-3** Composio proxy with rate limits.
- **RLY-4** The user can opt out of each relay function.
- **RLY-5** Devices pair with a QR code, or with a code of 10 letters to type when scanning isn't possible. Either works once and expires after 5 minutes. After a failed pairing, the window offers a QR code alone, which nobody can guess. Either side can unpair. Changing relays means pairing again.
- **RLY-6** Devices connect directly when they can. Otherwise the relay carries their messages, end-to-end encrypted, and stores none. No ports need to be open.
- **RLY-7** Files go directly, with no size limit. Without a direct link they are uploaded encrypted, for the paired device only, and deleted once fetched or after a day. Each device can upload 1 GB and 500 files a day. *(Changed 2026-12-24, TP-333: until the relay can transfer files, a phone's files go over the same encrypted link as its messages, in pieces, at most 50 MB each.)*
- **RLY-8** Phones prove to our hosted relay that they run the real tippi app, with App Attest or Play Integrity. Logs hold counts, never content.
- **RLY-9** The relay is one app-wide setting: ours or the address of another. It isn't part of onboarding.

### Plugins
- **PLG-1** Plugin types: connectors, skills, roles, models. Channels come later.
- **PLG-2** Install from the registry or from a file. Every plugin declares its permissions, and the user approves them.

---

## 9. Non-functional requirements

- **Performance:** see the targets in section 5. The UI stays responsive while agents stream.
- **Reliability:**
  - Crash-safe tasks (TASK-11).
  - Scheduled work is never silently dropped.
  - Every failure is either retried or escalated.
- **Offline:** local use works offline, except for connectors and cloud models.
- **Privacy:**
  - Local data stays on the user's computer unless they move it.
  - No tracking: the app has no analytics, telemetry or crash reporting, not even opt-in. *(Decided 2027-01-01.)*
  - Relay traffic is never stored.
- **Security:**
  - Isolation rules per `platform-tech-decisions.md`.
  - Secrets encrypted at rest.
  - The local UI is protected by a per-launch token.
- **Open source:** Apache-2.0, a public repo from day one, contributor docs, and a documented plugin and role format.
- **Accessibility:** keyboard navigation and screen-reader labels across the web UI.

---

## 10. Build order

| Milestone | Scope | Done when |
| --- | --- | --- |
| **M0: Foundations** | Engine skeleton, data layer (SQLite + Postgres), queue and scheduler, task journal, versioned API | Contract tests pass on both databases. A task survives a forced crash |
| **M1: Local chat agent** | Mac shell, web UI, model setup (keys, local models, subscriptions), hire flow, chat, task view | J1–J3 pass on a clean Mac |
| **M2: Sandbox and coding** | Projects, Seatbelt sandbox (bubblewrap on Linux), project pane, coding agents, undo | J4 passes. The coding agent completes a real repo task |
| **M3: Connectors** | Composio, connector permissions, MCP servers, the tippi Registry, scheduled jobs. Playbooks are deferred | J8 passes |
| **M4: Teamwork** | Multi-agent, approvals in the chat. Proactivity, the trust ladder and budgets are deferred | J7 passes |
| **M5: Relay and phones** | The relay, with pairing, direct links, file transfer, push and the Composio proxy, then the iPhone and Android apps | J9 passes on both phones |
| **M6: Your own server** | Install and pairing, server projects, moving a project there | J10 passes |
| **M7: Windows and Linux** | One shell bridge in the web UI, the Windows sandbox, both apps built side by side and released together | J1–J5 and J8 pass on Windows 10, Windows 11 and the main Linux families |
| **Launch** | 30+ roles, docs, website | The four lead roles are polished. The others pass their evals |
| **Later** | tippi's hosted cloud, with accounts | |

M5 to M7 aren't in a fixed order, except that phones and servers both need the relay first.

---

## 11. Open questions

1. **Environment tooling:** mise + uv + pnpm with recorded apt, or Nix.
2. **Relay limits:** free-tier limits on the Composio proxy, and who pays for heavy local users.
3. **Task records:** on hold. This conflicts with the principles doc, which says every task ends with a record.
4. **Windows sandbox:** if it runs late on Windows 10, whether to hold the Windows and Linux release for it.
5. **Browser access to the user's own server:** it opens no ports, so APP-3 needs a way in, or waits for our hosted cloud.
