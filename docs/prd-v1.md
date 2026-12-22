# tippi v1: Product Requirements

Working name · 2026-12-14 · Naveen Gupta · Status: ready to build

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

Deferred after v1, and removed from the code: playbooks and schedules (J5, PB-1..6), proactive watching (J6, PRO-1..7), the approval inbox, trust levels and the shadow week, per-agent budgets and monthly limits, the "pause all agents" switch and the task views. Requirements below that cover them are marked *(Deferred after v1.)* The engine still runs every message as a task (TASK-1..6, 10, 11).

---

## 1. Summary

tippi is an open-source platform for hiring AI agents that work like a good intern:
- they own a job
- they use your tools
- they ask before anything risky
- they keep working while you're away

It runs on your Mac with no account. You can move to our hosted cloud, or your own server, at any time and take everything with you.

## 2. Who it's for (v1)

- **Primary user:** technical founders and builders on a Mac who want agents doing real work across email, calendar, code, content and finance.
- **One user** per install or account. Teams come later.
- **Requirements:**
  - Apple silicon Mac on macOS 26 or later.
  - An iPhone is optional.
  - At least one model source: an API key, an existing subscription, or a local model.

## 3. Goals

1. **Fast start:** a first agent replies within 5 minutes of install, with no account.
2. **Early wow:** *(deferred after v1)* within an hour of connecting data, the agent delivers a discovery report of 3–5 findings, each with the work already done.
3. **Always working:** background work runs without the app open. Crashes and restarts never lose progress.
4. **Safe by default:** agents start in Manual, where nothing with an external effect happens without the user's approval. The user can let agents work on their own (Auto).
5. **Portable:** move local → cloud → local or self-hosted without losing agents, memory, files or setups.
6. **Any model:** API keys, subscriptions and local models.

## 4. Non-goals (v1)

- teams, roles or shared workspaces
- taste ledger and learning; task records are on hold
- managed model credits from us
- channels other than the app (no Slack, email or WhatsApp channels)
- Windows, Linux and Android apps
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
| Local → cloud move, typical project (< 1 GB) | < 10 min in total, < 2 min of agent pause |
| Mac idle footprint (shell + engine, no sandbox) | < 300 MB RAM (target to validate) |

---

## 6. Concepts

| Term | Meaning |
| --- | --- |
| **Agent** | A hired worker, defined by a job description, access, authority, a manager (the user) and a budget |
| **Role** | A ready-made agent template (like a theme). 30+ at launch |
| **Project** | One area of work: its own chats, files, memory and instructions, with the agents and connector accounts switched on in it, in its own folder |
| **Session** | One conversation or stream of work inside a project, with its own folder |
| **Task** | Any unit of work. Runs Frame → Work → Check → Release |
| **Playbook** | Plain-English recurring work (steps, triggers, checkpoints) that an agent follows |
| **Standing goal** | Something an agent watches for continuously ("no invoice overdue more than 7 days") |
| **Connector** | Access to an outside system (Gmail, GitHub…) |
| **Sandbox** | The OS sandbox every command and coding agent runs in: it can change files only in its project's folders |
| **Approval** | A human decision a task waits on before releasing an external effect |
| **Proactivity ladder** | Per action type: Notice → Suggest → Draft → Do then tell → Do quietly |
| **Artifact** | A versioned output an agent produced |

---

## 7. User journeys

Each journey lists its acceptance criteria.

### J1. Install and first run
1. The user downloads the Mac app and opens it. The engine starts in the background, and a menu-bar icon appears.
2. Onboarding asks for one model source: paste an API key, connect an existing subscription (Claude Code, Codex or Antigravity login), or pick a detected local model.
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

- Access (connectors and tools) defaults from the role.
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
3. For coding, the agent hands the work to Claude Code, Codex or Antigravity, using the user's own login, and their progress streams into the chat.
4. If the user doesn't like a change, they ask the agent to undo it.

- The conversation never restarts during the transition.
- Packages installed in the project folder stay there.

### J5. Recurring work *(deferred after v1)*
1. The user says "Every Monday at 9, summarise last week's GitHub activity and email it to me."
2. The agent asks clarifying questions, then writes a plain-English playbook.
3. The user reviews and edits it as a document, then saves it.
4. The playbook runs on schedule. Each run shows its history and output.

- Supported triggers: schedule (with time zone), a connector event, or manual.
- After downtime, a missed run executes once, not once per missed tick.
- "Run now" is available.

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
- Any MCP server can be added by URL or command.

### J9. Phone
1. The user installs the iOS app and pairs it with the Mac by scanning a QR code shown on the Mac.
2. The user receives notifications, approves or rejects with one tap, chats, and views tasks.

- Works away from home while the Mac is awake.
- Notifications carry no content through our servers; content is fetched from the Mac.
- The same app can also connect to a cloud account.

### J10. Move to the cloud and back
1. The user chooses "Move to cloud" and creates an account, the first time an account is needed.
2. A preflight check shows what moves, its size, and what won't work in the cloud (local models, desktop computer use, folders outside the project, CLI logins).
3. Upload runs in the background while the user keeps working.
4. Agents pause at a checkpoint, the remaining changes upload, and ownership switches to the cloud.
5. Agents resume in the cloud and re-check stale data. The local copy stays read-only as a rollback.

- The same flow works cloud → local, and to a self-hosted server.
- Nothing is lost: agents, memory, sessions, files, playbooks, schedules, and connector links.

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
- **CHAT-4** Chats can be archived and unarchived. An archived chat can be read but not continued. Each project archives chats left without activity for a number of days, set in its settings: 30 by default, on in every project. Chats with scheduled jobs, unfinished work, or a question waiting on the user are never auto-archived. *(Added 2026-12-20, TP-246.)*

### Projects, sandboxes and files
- **WS-1** A project holds chats, files, memory and instructions. Agents and connector accounts are added once for the app and switched on per project. *(Changed 2026-12-20, TP-280: workspaces became projects.)*
- **WS-2** Each project has its own folder, `~/tippi/<project id>`. Each session has its own folder in it, with its artifacts in `artifacts/` there. `shared/` holds project files. *(Changed 2026-12-22, TP-310: artifacts are kept per chat, not per project.)* A project can also add existing folders, which its agents reach by their full path.
- **WS-3** Every command and coding agent runs sandboxed to its project's folders: it can change files only there and can't read the rest of the Mac. Nothing to start or pause. Without a working sandbox, nothing runs.
- **WS-4** The project pane shows the chat's artifacts, the project's browser tabs and a file browser. *(Changed 2026-12-20, TP-304: no terminal tab. The agent's commands and their output show in the chat.)*
- **WS-5** Packages are installed into the project folder (`npm install`, `uv venv`), so they persist with it. *(Changed 2026-12-19, TP-272: no tracked install tool.)*
- **WS-6** *(Removed 2026-12-19, TP-272: no registered services. A background process runs until the app quits.)*
- **WS-7** Coding agents (Claude Code, Codex, Antigravity) run inside the sandbox with their own tools, using the user's own login. Their output streams to the chat.
- **WS-8** Upload and download files. Artifacts are the files an agent makes as a result for the user. Each has a version history, and each version is its own file. The user can see every chat's artifacts on the project page, and delete one with all its versions. Previews are read-only. *(Changed 2026-12-22, TP-310.)*
- **WS-9** tippi's own secrets (connector and model credentials) never enter the sandbox. The user's own command-line logins (Keychain, `gh`, `gcloud`, `az`, `aws` and the like) work in it, read-only. A coding agent's sign-in folder is reachable only in that agent's runs. *(Changed 2026-12-19, TP-272.)*
- **WS-10 (Mac)** Desktop computer use: an agent can drive the user's own browser and apps, after an explicit permission prompt, with a visible "agent is in control" indicator and a stop control.
- **WS-11** Undo: the project, and each folder it added, is snapshotted before each command, file write and coding agent run. The user asks the agent to put files back. Snapshots are kept for 14 days, up to 1 GB per folder.

### Memory
- **MEM-1** Agents remember facts about the user, the business and its people across sessions.
- **MEM-2** The user can view, edit and delete what an agent remembers.
- **MEM-3** Memory search combines keyword and meaning-based search, and works offline.

### Models
- **MOD-1** API keys: Anthropic, OpenAI, Google, OpenRouter and any OpenAI-compatible endpoint.
  - A key is verified before it is saved. When adding one, the user picks the model that new agents start with.
- **MOD-2** Subscriptions through the vendors' own CLIs (Claude Code, Codex, Antigravity), under each vendor's terms.
- **MOD-3** Local models: Ollama, LM Studio and llama.cpp are detected automatically.
- **MOD-4** Usage and estimated cost per agent and per task.

### Connectors
- **CON-1** v1 connectors run through Composio, via our relay by default:
  - Gmail, Google Calendar, Google Drive
  - Outlook and Microsoft 365 Calendar
  - Slack, GitHub, Notion, Linear
  - plus the wider Composio catalog
- **CON-2** Option: the user brings their own Composio key, which bypasses the relay.
- **CON-3** Add any MCP server.
- **CON-4** Every connector and plugin declares the permissions it uses. The user approves them per agent.
- **CON-5** The app discloses that relay traffic isn't stored.

### Playbooks and schedules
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
- **APP-1a (Notifications):** one framework: agents and the engine raise events, and each goes to every channel the user has on. v1 has the Mac channel; iPhone push (APP-2) uses the same framework later.
  - Event types, each on or off: approval needed (also an agent's question), error, task finished (top-level tasks only, including an agent's own updates). Suggestions and scheduled runs come with their features.
  - Approvals and errors are time-sensitive, finished tasks normal. The OS Focus settings decide what breaks through. tippi has no quiet hours or digests of its own.
  - Every notification opens its chat at the event. Approvals are answered in the chat, never from the banner.
  - One event, one notification: once resolved (decided, answered, or its chat opened), it is withdrawn.
  - Mac: grouped per chat, delivered while the window is closed, sound on or off, none for the chat on screen. macOS permission is asked after the user's first message, not in onboarding.
- **APP-2 (iOS):**
  - QR pairing with the Mac
  - chat, approvals, notifications, task views
  - can also connect to a cloud account
- **APP-3 (Web):** the same UI in the browser for cloud and self-hosted users.

### Cloud, accounts and self-hosting
- **CLD-1** An account is needed only for the cloud. Local use never requires one.
- **CLD-2** Cloud agents keep working, and schedules keep running, with every app closed.
- **CLD-3** Self-hosting:
  - one-command install
  - runs on any Linux server the user provides
  - the same features as our cloud
  - the strongest available sandbox is picked for that machine

### Moving between local, cloud and self-hosted
- **MOVE-1** Local → cloud, cloud → local, and either to self-hosted.
- **MOVE-2** A preflight check shows what moves, its size, and what won't work at the destination.
- **MOVE-3** Background upload, then a short pause at a checkpoint, then handover, then verification.
- **MOVE-4** The source stays read-only as a rollback for a set period.
- **MOVE-5** Everything moves: agents, memory, sessions, files, playbooks, schedules, environments (rebuilt from lockfiles), services, connector links.

### Relay (our servers)
- **RLY-1** Anonymous registration for each install.
- **RLY-2** Push notifications carry no content.
- **RLY-3** Composio proxy with rate limits.
- **RLY-4** The user can opt out of each relay function.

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
  - Local data stays on the Mac unless the user moves it.
  - No telemetry without opt-in on local installs.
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
| **M3: Connectors** | Relay (Composio proxy), connector permissions, MCP servers. Playbooks and schedules are deferred | J8 passes |
| **M4: Teamwork** | Multi-agent, approvals in the chat. Proactivity, the trust ladder and budgets are deferred | J7 passes |
| **M5: iPhone** | iOS shell, QR pairing, WebRTC, push via relay | J9 passes |
| **M6: Cloud and portability** | Cloud platform, accounts, Firecracker fleet, moves in every direction, self-host install (gVisor and Firecracker) | J10 passes in every direction |
| **Launch** | 30+ roles, docs, website | The four lead roles are polished. The others pass their evals |

---

## 11. Open questions

1. **Unit of a move:** account, agent or project. Proposed: project.
2. **Environment tooling:** mise + uv + pnpm with recorded apt, or Nix.
3. **Relay limits:** free-tier limits on the Composio proxy, and who pays for heavy local users.
4. **Phone-to-Mac signaling:** through our relay (proposed) or user-run only.
5. **Local telemetry:** opt-in anonymous usage stats, or none.
6. **Task records:** on hold. This conflicts with the principles doc, which says every task ends with a record.
