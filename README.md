# tippi

Open-source platform for hiring AI agents that work like a good intern: they own a job, use your
tools, ask before anything risky, and keep working while you're away. Runs on your Mac with no
account.

Status: early development. See [`docs/prd-v1.md`](docs/prd-v1.md) for scope and
[`AGENTS.md`](AGENTS.md) for how to contribute.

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

Build the Mac app (Xcode 27 or later):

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

## License

Apache-2.0
