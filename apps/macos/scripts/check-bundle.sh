#!/usr/bin/env bash
# Fails if the packaged app breaks the size and packaging rules in AGENTS.md > Build & packaging.
# Usage: apps/macos/scripts/check-bundle.sh path/to/tippi.app [budget_mb]
set -uo pipefail

APP="${1:?usage: check-bundle.sh path/to/tippi.app [budget_mb]}"
BUDGET_MB="${2:-200}"
fail=0
bad() { echo "FAIL: $*"; fail=1; }

# 1. Size budget
size_mb=$(du -sm "$APP" | cut -f1)
echo "App size: ${size_mb} MB (budget ${BUDGET_MB} MB)"
[ "$size_mb" -le "$BUDGET_MB" ] || bad "app is ${size_mb} MB, over budget"

# 2. Files that must never ship
check() { # label, then find predicates
  local label="$1"; shift
  local hits
  hits=$(find "$APP" "$@" -print 2>/dev/null | head -5)
  [ -z "$hits" ] || { bad "$label"; echo "$hits" | sed 's/^/    /'; }
}
check "other-OS binaries"     \( -path '*/linux*' -o -path '*/win32*' -o -name '*.dll' -o -name '*.so' -o -name '*.so.*' \)
check "x64 binaries"          \( -path '*/x64/*' -o -path '*x86_64*' \)
check "source maps"           -name '*.map'
check "type definitions"      \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \)
check "@types packages"       -path '*/node_modules/@types'
check "onnxruntime-web"       -path '*/node_modules/onnxruntime-web'
check "bundled Codex CLI"     -path '*/node_modules/@openai/codex*'
check "test/example dirs"     -type d \( -name test -o -name tests -o -name __tests__ -o -name examples \) -path '*/node_modules/*'
check "docs and READMEs"      -path '*/node_modules/*' \( -iname 'readme*' -o -iname 'changelog*' -o -type d -name docs \)

# 3. The engine says it is ES modules: without that, Node reads package.json files above it,
#    which the sandbox refuses, and coding agents can't start.
grep -q '"type": "module"' "$APP/Contents/Resources/engine/app/package.json" 2>/dev/null ||
  bad "engine/app/package.json must declare \"type\": \"module\""

# 4. Duplicate large files in the same folder (e.g. a symlinked dylib copied
#    twice). Same size is enough: separately signed copies differ only in
#    their code signature, so their hashes don't match.
dups=$(find "$APP" -type f -size +5M -exec wc -c {} + | grep -v ' total$' |
  awk '{ path=$2; dir=path; sub(/\/[^\/]*$/, "", dir); key=dir" "$1; if (key in seen) print seen[key]" == "path; else seen[key]=path }')
[ -z "$dups" ] || { bad "duplicate large files (copied symlinks?)"; echo "$dups" | sed 's/^/    /'; }

# 5. Biggest items, for the log
echo "Largest files:"
find "$APP" -type f -size +10M -exec du -m {} + 2>/dev/null | sort -rn | head -10 | sed 's/^/    /'

[ "$fail" -eq 0 ] && echo "PASS" || { echo "Bundle check failed. See AGENTS.md > Build & packaging."; exit 1; }
