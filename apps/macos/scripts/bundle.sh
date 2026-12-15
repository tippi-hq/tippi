#!/bin/sh
# Build Dotkin.app: the Swift shell, a Node runtime, the engine, the web UI and the roles,
# signed inside-out with the hardened runtime.
#
#   DOTKIN_SIGN_IDENTITY  codesigning identity. Default "-" signs ad hoc, which needs no key and
#                         so never prompts for the keychain: right for local builds. Releases
#                         pass "Developer ID Application: BitQit Private Limited (2YQW256Z8K)".
#   DOTKIN_NODE           Node binary to ship (default: the node on PATH)
set -eu

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAC="$ROOT/apps/macos"
APP="$MAC/build/Dotkin.app"
RESOURCES="$APP/Contents/Resources"
IDENTITY=${DOTKIN_SIGN_IDENTITY:--}
NODE=${DOTKIN_NODE:-$(command -v node)}
VERSION=$(node -p "require('$ROOT/apps/engine/package.json').version")
BUILD=$(git -C "$ROOT" rev-list --count HEAD)

# Releases get the hardened runtime and a secure timestamp, which notarization requires. Ad hoc
# builds get neither: the hardened runtime's library validation needs a Team ID, which an ad hoc
# signature lacks, so Node could not load the SQLite extension.
case "$IDENTITY" in
  "Developer ID"*) RELEASE="--options runtime --timestamp" ;;
  *) RELEASE="--timestamp=none" ;;
esac
# shellcheck disable=SC2086 # RELEASE is a list of flags.
sign() { codesign --force $RELEASE --sign "$IDENTITY" "$@"; }

pnpm -C "$ROOT" build
swift build -c release --package-path "$MAC"
BIN=$(swift build -c release --package-path "$MAC" --show-bin-path)

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RESOURCES/engine"
cp "$BIN/Dotkin" "$APP/Contents/MacOS/Dotkin"
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" "$MAC/Resources/Info.plist" \
  > "$APP/Contents/Info.plist"

# A flat node_modules: code signing rejects the symlinks of pnpm's default layout.
pnpm -C "$ROOT" --filter @dotkin/engine --config.node-linker=hoisted deploy --prod --legacy \
  "$RESOURCES/engine/app"
cp "$NODE" "$RESOURCES/engine/node"
cp -R "$ROOT/apps/web/.output/public" "$RESOURCES/web"
mkdir -p "$RESOURCES/roles"
# No trailing slash: BSD cp copies a folder's contents, not the folder, when given one.
for role in "$ROOT"/roles/*/; do
  role=${role%/}
  cp -R "$role" "$RESOURCES/roles/"
  test -f "$RESOURCES/roles/$(basename "$role")/role.md" || { echo "missing role $role" >&2; exit 1; }
done

find "$RESOURCES" -type f \( -name '*.dylib' -o -name '*.node' \) | while read -r library; do
  sign "$library"
done
sign --entitlements "$MAC/Node.entitlements" "$RESOURCES/engine/node"
sign --entitlements "$MAC/Dotkin.entitlements" "$APP"
codesign --verify --strict --deep "$APP"
echo "Built $APP ($VERSION, build $BUILD)"
