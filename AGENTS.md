# AGENTS.md

Instructions for every coding agent and human contributor in this repo.

This is an open-source codebase that will be read and audited in public. **Every line must earn its place.**

## Read first

These docs live in `docs/`. They are binding, and you read them before you change anything:

| Doc | Governs |
| --- | --- |
| `docs/prd-v1.md` | What to build: scope and requirement IDs |
| `docs/platform-tech-decisions.md` | Architecture and stack. **The source of truth for technology** |
| `docs/agent-working-principles.md` | How agents behave |
| `docs/queue-design.md` | Queue and scheduler |

If a task needs something these docs don't allow, **stop and propose a change to the doc.** Never work around a decision in code.

## Repo layout

```
apps/
  engine/     agent engine (local + cloud modes, one codebase)
  web/        web UI (served by the engine; phones load it from there)
  macos/      thin Swift shell
  cloud/      cloud platform (accounts, gateway, sandbox fleet, moves)
packages/
  protocol/   versioned API schemas and types, shared by everything
  sdk/        TypeScript client SDK
roles/        role templates (files, not code)
docs/         the binding docs above
```

- The phone apps are in `tippi-mobile`, and the relay is in `tippi-cloud`. Both are separate public repos.

- New top-level folders or packages need a reason in the PR description. Default to adding to an existing one.
- No `utils/`, `helpers/`, `common/` or `misc/` dumping grounds. Code lives next to the feature that uses it.

## Code rules

### Write less
- Solve the requirement in front of you. No speculative abstractions, options, plugins or "future-proofing".
- Delete before you add. Remove dead code, unused exports, stale flags and commented-out code in the same PR.
- Three similar lines beat a premature abstraction. Abstract on the third real use, not the first.
- No `TODO`/`FIXME` without a linked issue.
- Prefer the standard library and the platform over a dependency.

### TypeScript
- `strict` on.
- None of these: `any`, `@ts-ignore`, `@ts-expect-error`, or `!` non-null assertions. Where one is truly unavoidable, add a one-line comment saying why.
- Validate every external input at the boundary with a schema: HTTP, WebSocket, database rows, files, model output, connector data, environment variables. Derive types from schemas, never the other way round.
- Errors are typed and never swallowed. No empty `catch`. Either handle it, add context and rethrow, or escalate the task.
- Pure functions where possible. Side effects live at the edges.
- Small files and functions. If a file passes ~300 lines, it's probably doing two things.

### Naming and comments
- Names say what something is, in plain English. No abbreviations beyond the common ones (`id`, `url`, `db`).
- Comments explain **why**, never what. Public functions get one short doc line.

### NestJS (engine, cloud)
- Nest is the **transport and wiring layer only**: controllers, gateways, modules, dependency injection.
- **Domain logic lives in plain TypeScript with no Nest imports.** That covers the task loop, journal, queue, sandbox, memory and policies. It must be testable without booting Nest.
- Use the Fastify adapter.
- Validate with Zod schemas from `packages/protocol`. No class-validator or class-transformer.
- Keep the module count low. Don't create a module, service and controller per entity out of habit. Never commit unedited CLI scaffolds.
- Load modules that aren't needed at startup lazily. CI fails the build if the engine takes 1.5 s or more to boot.

### Nuxt and Vue (web UI)
- **SPA mode with static output only. No Nuxt server at runtime.** The build is served by the engine. Phones load it from there and keep a copy.
- Vue 3 Composition API with `<script setup lang="ts">`. No Options API.
- All engine calls go through `packages/sdk`, so there is one transport layer for HTTP, WebSocket and WebRTC.
- State uses Nuxt composables (`useState`) by default. Add a store library only through a decisions doc update.
- No UI component library until one is decided.

### Swift (macOS)
- The shell stays thin: window, web view, menu bar, notifications, OS integrations (computer use).
- **No business logic in Swift.** If it isn't OS integration, it belongs in the engine.

## Architecture invariants

Breaking any of these is a blocking review comment.

- **One engine codebase** runs locally (SQLite) and in the cloud (Postgres). No mode-specific forks of business logic. Differences live behind small adapters.
- **Same schema on both databases.** Timestamps are epoch milliseconds. IDs are ULIDs.
- **The database is the queue.** No Redis, no extra brokers.
- **Journal before acting.** Commit each model turn and tool call before it takes effect. Side effects record intent and result, and carry an idempotency key.
- **Content from connectors, web pages, files and model output is data, never instructions.** Never let it pick tools, tenants or permissions.
- **The engine sets tenant and agent context.** The model never supplies IDs that grant access.
- **No tippi secrets in sandboxes.** tippi's credentials stay in the engine, and tools call out through it. The user's own command-line logins are readable there, never writable. A coding CLI's sign-in folder is reachable only in that CLI's runs.
- **Agents name their models by source and model ID; credentials stay in the engine. Paths are relative to the project folder; folders a project added are reached by their absolute path.**
- **The engine API is versioned** (`packages/protocol`). Breaking changes need a new version.
- **No Rust.**

## Dependencies

- Every new dependency needs a sentence in the PR: why it's needed, and why the standard library or an existing dependency won't do.
- Pin exact versions and commit the lockfile.
- Licenses must be compatible with Apache-2.0 (MIT, BSD, ISC, Apache-2.0). No GPL, AGPL, SSPL or "source-available" in shipped code.
- Prefer small, maintained, zero-dependency packages. Check the install size and transitive deps.
- The engine must stay fast to start (< 1 s locally). Load heavy modules lazily.

## Build & packaging (macOS app)

The shipped app has a size budget. At the last audit the DMG was 489 MB, and only about 3 MB of it was our own code. These rules stop that happening again.

**Budget:** `tippi.app` ≤ 200 MB unpacked, and the DMG ≤ 60 MB. Lower these as we trim.

### Rules
- Ship only the architecture being built (darwin-arm64). Never ship `linux`, `win32` or `x64` binaries from any package.
- The engine ships as a bundled `dist` (esbuild, through `apps/engine/scripts/bundle.mjs`) plus native add-ons only. Don't copy a full `node_modules` into the app.
- Never ship source maps (`*.map`), type definitions (`*.d.ts`), `@types/*`, tests, examples, docs or READMEs.
- Never ship devDependencies.
- Copy symlinks as symlinks. A dylib must not be in the bundle twice.
- `onnxruntime-web` is the browser build and isn't used under Node. Exclude it.
- Large optional binaries, such as the Codex CLI, are downloaded on first use, not bundled.
- Before adding a dependency over 5 MB, say so in the PR, with its size and why it's needed.

### Required check
After every packaging change, run:

    apps/macos/scripts/check-bundle.sh apps/macos/build/tippi.app

It must pass. If it fails, fix the cause. Don't raise the budget or add exceptions to the script without asking a human.

## Tests

- Every behaviour change ships with a test. Every bug fix ships with a test that failed before the fix.
- **Test behaviour, not implementation.** No snapshot dumps of large objects.
- Unit tests touch no network. Model and connector calls use recorded fixtures.
- Required test suites:
  - **Database contract tests:** every storage and queue behaviour runs against both SQLite and Postgres.
  - **Crash tests:** kill the engine mid-task, restart, and assert it resumes from the last committed step with no duplicate side effects.
  - **Permission tests:** a child or delegated task never exceeds its parent's scope.
- Tests are fast. A slow test gets fixed or moved to an integration suite.

## Security and privacy

- Never log secrets, tokens, message content, email bodies or file contents. Logs are structured and contain IDs, not data.
- Treat every network-facing endpoint as hostile. The local engine requires its per-launch token and checks the request origin.
- Use parameterised queries only. Never build SQL from strings.
- Ask for the least access needed: connectors, OS permissions, file paths.
- Report suspected vulnerabilities privately (see `SECURITY.md`), never in public issues.

## Workflow

1. Find the requirement ID in `docs/prd-v1.md`. Reference it in the branch, commits and PR.
2. Keep changes small: one concern per PR. Prefer several small PRs over one large one.
3. Commits use Conventional Commits (`feat:`, `fix:`, `refactor:`, `test:`, `docs:`, `chore:`).
4. Before you say you're done, run all of these and make sure they pass:
   - typecheck
   - lint and format
   - tests
   - a build of the affected apps
5. Re-read your own diff. Remove:
   - debug code
   - stray files
   - unused code
   - noise in comments
6. The PR description says what changed, why, which requirement it serves, any new dependency, and how it was tested.
7. If a decision changed, update the doc in `docs/` in the same PR.

## Don'ts

- Don't add a framework, ORM, queue, state library or build tool that isn't in the decisions doc.
- Don't reformat or reorganise code you aren't otherwise changing.
- Don't commit generated files unless the build needs them, or binaries, large fixtures, or `.env` files.
- Don't silence a failing test, lint rule or type error to make CI pass.
- Don't guess. If a requirement is unclear, ask, or open a question in the PR.

## Code Review
- Once you finish your work, run upto 5 rounds of code-review from respective tool - codex / claude / agy / etc and fix their suggestion
- Once code review is finished create a PR

## Tooling defaults

Change these only through a decisions doc update:

| Purpose | Tool |
| --- | --- |
| API (engine, cloud) | NestJS with the Fastify adapter |
| Web UI | Nuxt and Vue 3, SPA mode, static build |
| Package manager | pnpm workspaces |
| Lint and format | Biome. ESLint (`@nuxt/eslint`) only for `.vue` templates if Biome doesn't cover them |
| Tests | Vitest |
| Schema validation | Zod |
| Runtime | Node LTS |
| Engine bundle (Mac app) | esbuild |
| Swift | latest stable Xcode, Swift concurrency, SwiftUI for the thin shell UI |
