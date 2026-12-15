# Guest: the sandbox base image

Every workspace gets one Linux sandbox (WS-1, WS-3). Every sandbox provider boots the same root filesystem, built from the `Dockerfile` here. There is no guest daemon. The engine runs processes through the sandbox host API's exec call (argv, cwd and env in; streamed stdout, stderr and exit code out), so every helper here is a plain command.

## What's in the image

- Debian 13 (trixie) slim, from the official `node` image
- Node 24 LTS, with pnpm through corepack (`COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, so a project's `packageManager` version downloads without a prompt)
- Python 3 and uv
- git, curl, ca-certificates, build-essential, ripgrep, jq, unzip
- Chromium from Debian, which gets security updates on every rebuild. Fonts: Liberation, Noto CJK, Noto Color Emoji
- `dotkin-browser`, the browser helper described below

Processes run as `agent` (uid 1000). `agent` has passwordless `sudo` for `apt-get` and `apt` only. That states intent: it is not a security boundary, the sandbox is. Nothing in the image holds a secret (WS-9).

The image's command is `sleep infinity`. Run it with an init process (`docker run --init`) so that exited browser processes are reaped.

## Fixed paths

Paths are fixed so that a workspace can move between machines (see "Local ↔ cloud" in `docs/platform-tech-decisions.md`).

| Path | Holds |
| --- | --- |
| `/workspace` | The workspace folder, mounted by the provider. The working directory |
| `/opt/dotkin/bin` | Dotkin's helpers. On `PATH` |
| `/home/agent/.cache/dotkin/browser` | The browser profile |

The browser profile sits outside `/workspace` on purpose. Cookies and site logins never show up in the user's file browser, and they are not copied when the workspace moves. Deleting the profile only signs the agent out of sites.

## Build and test locally

```sh
docker build -t dotkin-base:dev apps/guest
apps/guest/smoke.sh
```

`smoke.sh` builds the image, starts a container, and drives it with `docker exec`, the same way the engine uses exec. It removes the container when it finishes.

## Publishing

`.github/workflows/base-image.yml` builds `linux/amd64` and `linux/arm64` and pushes `ghcr.io/<owner>/dotkin-base:<version>` and `:sha-<commit>`. It runs when a `base-v<version>` tag is pushed, for example `base-v1.0.0`, or when it is started by hand with a version. Published versions are kept forever, so the workflow refuses to push a version that already exists.

## `dotkin-browser`

`dotkin-browser` drives one persistent headless Chromium with `playwright-core`. Each call takes one JSON command as its only argument:

```sh
dotkin-browser '{"action":"goto","url":"https://example.com"}'
```

| Command | Does |
| --- | --- |
| `{"action":"goto","url":"..."}` | Opens the URL (`http`, `https`, `file`, `data` or `about`) and waits for `load` |
| `{"action":"click","selector":"..."}` or `{"action":"click","text":"..."}` | Clicks the first element that matches the CSS/Playwright selector or contains the text |
| `{"action":"type","selector":"...","text":"...","submit":false}` | Replaces the field's value. `submit: true` then presses Enter |
| `{"action":"screenshot"}` | Captures the 1280×800 viewport |
| `{"action":"text"}` | Returns the page's visible text, cut to 20,000 characters |
| `{"action":"back"}` | Goes back one page |
| `{"action":"close"}` | Shuts Chromium down |

It prints exactly one JSON line to stdout:

- Success: `{"ok":true,"url":"...","title":"..."}`. `text` adds `"text"`, plus `"truncated":true` when it was cut. `screenshot` adds `"screenshot"`, a base64 JPEG (quality 75), which is much smaller than PNG for real pages. `close` prints only `{"ok":true}`.
- Failure: `{"ok":false,"error":"..."}`. This covers invalid commands, failed navigation and timeouts. The exit code is still 0. A nonzero exit code means the helper itself crashed.

Each action times out after 30 seconds.

When no Chromium is listening, the first call starts one. It runs detached, so it outlives the call, and it listens for the DevTools protocol on `127.0.0.1:9222` inside the sandbox. Every call connects to it, reuses its first tab, and disconnects, so the page, history and cookies carry over between calls. Chromium runs with `--no-sandbox`, because container runtimes often deny the kernel features its own sandbox needs, and the sandbox VM is the isolation boundary.
