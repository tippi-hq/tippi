# Dotkin

Open-source platform for hiring AI agents that work like a good intern: they own a job, use your
tools, ask before anything risky, and keep working while you're away. Runs on your Mac with no
account.

Status: early development. See [`docs/prd-v1.md`](docs/prd-v1.md) for scope and
[`AGENTS.md`](AGENTS.md) for how to contribute.

## Develop

Requires Node 24.15 or later (`nvm use` reads `.nvmrc`), pnpm 10 and Docker (for the Postgres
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
pnpm --filter @dotkin/engine start
```

It prints one JSON line with the URL to open, including its per-launch token.

To work on the UI with hot reload, start the engine on a fixed port and token, then run Nuxt,
which forwards `/v1` to it:

```sh
DOTKIN_PORT=4100 DOTKIN_TOKEN=<any 32+ characters> pnpm --filter @dotkin/engine start
DOTKIN_TOKEN=<the same token> pnpm --filter @dotkin/web dev
```

Build the Mac app (Xcode 27 or later):

```sh
apps/macos/scripts/bundle.sh          # ad hoc signed, for this Mac
DOTKIN_SIGN_IDENTITY="Developer ID Application: BitQit Private Limited (2YQW256Z8K)" \
  apps/macos/scripts/bundle.sh        # release signing
```

The app is written to `apps/macos/build/Dotkin.app`. Engine logs go to `~/Library/Logs/Dotkin`.
Test the shell's sandbox host with `swift test --package-path apps/macos`. The first sandbox
downloads a Linux kernel (a 290 MB archive) and an init image into
`~/Library/Application Support/Dotkin/sandbox`.

## License

Apache-2.0
