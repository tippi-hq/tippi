# Dotkin

Open-source platform for hiring AI agents that work like a good intern: they own a job, use your
tools, ask before anything risky, and keep working while you're away. Runs on your Mac with no
account.

Status: early development. See [`docs/prd-v1.md`](docs/prd-v1.md) for scope and
[`AGENTS.md`](AGENTS.md) for how to contribute.

## Develop

Requires Node 24, pnpm 10 and Docker (for the Postgres contract tests).

```sh
pnpm install
pnpm build
pnpm test        # runs every storage and queue test on SQLite and Postgres
pnpm lint
```

Run the engine locally:

```sh
pnpm --filter @dotkin/engine start
```

It prints one JSON line with the URL to open, including its per-launch token.

## License

Apache-2.0
