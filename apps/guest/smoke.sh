#!/usr/bin/env bash
# Builds the sandbox base image, then checks its tools and the browser helper through
# `docker exec`, the same way the engine reaches a sandbox.
set -euo pipefail

image="${IMAGE:-dotkin-base:smoke}"
container="dotkin-smoke-$$"
guest_dir="$(cd "$(dirname "$0")" && pwd)"

docker build --tag "$image" "$guest_dir"

trap 'docker rm --force "$container" >/dev/null 2>&1 || true' EXIT
docker run --detach --init --name "$container" "$image" >/dev/null

in_sandbox() { docker exec "$container" "$@"; }

# expect <description> <jq filter> <json>: the filter must hold for the JSON line.
expect() {
  if printf '%s' "$3" | docker exec --interactive "$container" jq --exit-status "$2" >/dev/null; then
    echo "ok   $1"
  else
    echo "FAIL $1: ${3:0:400}" >&2
    exit 1
  fi
}

in_sandbox sh -c 'node --version && pnpm --version && python3 --version && uv --version \
  && git --version && rg --version | head -n 1 && jq --version && chromium --version'
expect 'runs as agent (uid 1000) in /workspace' '. == "1000 /workspace"' \
  "\"$(in_sandbox sh -c 'echo "$(id -u) $(pwd)"')\""
in_sandbox sudo --non-interactive apt-get --version >/dev/null && echo 'ok   passwordless sudo apt-get'

browser() { in_sandbox dotkin-browser "$1"; }

expect 'goto' '.ok and .url == "data:text/html,<h1>hi</h1>"' \
  "$(browser '{"action":"goto","url":"data:text/html,<h1>hi</h1>"}')"
expect 'text from the same page' '.ok and (.text | contains("hi"))' \
  "$(browser '{"action":"text"}')"
expect 'screenshot is a JPEG' '.ok and (.screenshot | startswith("/9j/") and length > 1000)' \
  "$(browser '{"action":"screenshot"}')"
expect 'viewport is 1280x800' '.ok and .title == "1280x800"' \
  "$(browser '{"action":"goto","url":"data:text/html,<script>document.title=innerWidth+\"x\"+innerHeight</script>"}')"
browser '{"action":"goto","url":"data:text/html,<form onsubmit=\"document.title=q.value;return false\"><input id=q></form><button id=go onclick=\"document.body.append(this.id)\">Go</button>"}' >/dev/null
expect 'type and submit' '.ok and .title == "dotkin"' \
  "$(browser '{"action":"type","selector":"#q","text":"dotkin","submit":true}')"
expect 'click by text' '.ok' "$(browser '{"action":"click","text":"Go"}')"
expect 'click took effect' '.text | endswith("go")' "$(browser '{"action":"text"}')"
expect 'invalid command is a handled error' '.ok == false and (.error | length > 0)' \
  "$(browser '{"action":"fly"}')"
expect 'close' '.ok' "$(browser '{"action":"close"}')"

echo 'smoke: all checks passed'
