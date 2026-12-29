#!/bin/sh
# Build tippi.app: the Swift shell, a Node runtime, the engine, the web UI and the roles,
# signed inside-out with the hardened runtime. The app has a size budget: check it with
# check-bundle.sh, and see AGENTS.md > Build & packaging.
#
#   TIPPI_SIGN_IDENTITY  codesigning identity. Default "-" signs ad hoc, which needs no key and
#                         so never prompts for the keychain: right for local builds. Releases
#                         pass "Developer ID Application: BitQit Private Limited (2YQW256Z8K)".
#   TIPPI_NODE           Node binary to ship (default: the node on PATH)
#   TIPPI_PROVISION_PROFILE  Developer ID provisioning profile with Time Sensitive Notifications,
#                         which a release must have. With it, the app reads its master key without
#                         a password prompt, and approvals and errors can break through Focus.
#   TIPPI_BUILD          the release's build number, one more per release (default 0: not a release)
#   TIPPI_MIN_SHELL_BUILD the oldest app this build's engine runs in (default TIPPI_BUILD)
#   TIPPI_UPDATES_URL    the update feed's base URL. Without it the app never updates itself.
set -eu

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAC="$ROOT/apps/macos"
APP="$MAC/build/tippi.app"
RESOURCES="$APP/Contents/Resources"
IDENTITY=${TIPPI_SIGN_IDENTITY:--}
NODE=${TIPPI_NODE:-$(command -v node)}
VERSION=$(node -p "require('$ROOT/apps/engine/package.json').version")
BUILD=${TIPPI_BUILD:-0}
MIN_SHELL_BUILD=${TIPPI_MIN_SHELL_BUILD:-$BUILD}
UPDATES_URL=${TIPPI_UPDATES_URL:-}
FEED_URL=${UPDATES_URL:+${UPDATES_URL%/}/stable/appcast.xml}

# Without its profile an app can't see the master key an earlier release saved: it would make a
# new one, and the user's saved secrets would no longer open.
if [ "$BUILD" != 0 ] && [ -z "${TIPPI_PROVISION_PROFILE:-}" ]; then
  echo "a release (TIPPI_BUILD=$BUILD) needs TIPPI_PROVISION_PROFILE" >&2
  exit 1
fi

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
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Frameworks" "$RESOURCES/engine"
cp "$BIN/Tippi" "$APP/Contents/MacOS/Tippi"
install_name_tool -add_rpath @executable_path/../Frameworks "$APP/Contents/MacOS/Tippi"
# Sparkle, for arm64 only, without the XPC services only sandboxed apps need.
ditto --arch arm64 "$BIN/Sparkle.framework" "$APP/Contents/Frameworks/Sparkle.framework"
rm -rf "$APP/Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices" \
  "$APP/Contents/Frameworks/Sparkle.framework/XPCServices"
# The wake helper ships in every build, but the app only registers it when signed by a team.
cp "$BIN/TippiWake" "$APP/Contents/MacOS/TippiWake"
mkdir -p "$APP/Contents/Library/LaunchDaemons"
cp "$MAC/Resources/dev.tippi.wake.plist" "$APP/Contents/Library/LaunchDaemons/"
sed -e "s/__VERSION__/$VERSION/" -e "s/__BUILD__/$BUILD/" \
  -e "s|__UPDATES_URL__|$UPDATES_URL|" -e "s|__FEED_URL__|$FEED_URL|" \
  "$MAC/Resources/Info.plist" > "$APP/Contents/Info.plist"

# The icon is built from its SVG master so no binaries live in the repo.
ICONSET=$(mktemp -d)/AppIcon.iconset
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -s format png -z $size $size "$MAC/Resources/AppIcon.svg" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  sips -s format png -z $((size * 2)) $((size * 2)) "$MAC/Resources/AppIcon.svg" \
    --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$RESOURCES/AppIcon.icns"

# The engine as one bundled file, plus the few packages that must stay on disk (native code,
# and the Codex adapter), trimmed to darwin-arm64.
node "$ROOT/apps/engine/scripts/bundle.mjs" "$RESOURCES/engine/app"
cp "$NODE" "$RESOURCES/engine/node"
# Local and debug symbols are a fifth of Node and half of the shell, and nothing reads them:
# native add-ons link only Node's exported symbols. Both are signed again below.
for binary in "$APP/Contents/MacOS/Tippi" "$RESOURCES/engine/node"; do
  codesign --remove-signature "$binary"
  strip -x -S "$binary"
done
cp -R "$ROOT/apps/web/.output/public" "$RESOURCES/web"
mkdir -p "$RESOURCES/roles"
# No trailing slash: BSD cp copies a folder's contents, not the folder, when given one.
for role in "$ROOT"/roles/*/; do
  role=${role%/}
  cp -R "$role" "$RESOURCES/roles/"
  test -f "$RESOURCES/roles/$(basename "$role")/role.md" || { echo "missing role $role" >&2; exit 1; }
done

# What this engine is, for the app choosing between its own engine and downloaded ones. CI packs
# Resources' engine, web, roles and this file as the build's engine update.
printf '{"build":%s,"version":"%s","minShellBuild":%s}\n' "$BUILD" "$VERSION" "$MIN_SHELL_BUILD" \
  > "$RESOURCES/build.json"

# Notarization rejects any unsigned Mach-O, including the executables npm packages ship (Codex).
find "$RESOURCES" -type f \( -name '*.dylib' -o -name '*.node' -o -perm +111 \) | while read -r file; do
  case $(file -b "$file") in Mach-O*) sign "$file" ;; esac
done
sign --entitlements "$MAC/Node.entitlements" "$RESOURCES/engine/node"
# Sparkle's helpers, then the framework, as Sparkle's own signing guide lays out.
SPARKLE="$APP/Contents/Frameworks/Sparkle.framework"
sign "$SPARKLE/Versions/B/Autoupdate"
sign "$SPARKLE/Versions/B/Updater.app"
sign "$SPARKLE"
# The app holds the helper to this identifier, and the helper holds the app to its own.
sign --identifier dev.tippi.wake "$APP/Contents/MacOS/TippiWake"
ENTITLEMENTS="$MAC/tippi.entitlements"
if [ -n "${TIPPI_PROVISION_PROFILE:-}" ]; then
  # A profile only means something on an app signed by the team it was issued to.
  case "$IDENTITY" in
    "Developer ID"*) ;;
    *) echo "TIPPI_PROVISION_PROFILE needs a Developer ID identity" >&2; exit 1 ;;
  esac
  PROFILE=$(mktemp)
  security cms -D -i "$TIPPI_PROVISION_PROFILE" > "$PROFILE"
  read_profile() { /usr/libexec/PlistBuddy -c "Print :Entitlements:$1" "$PROFILE"; }
  # One value per assignment, so a key missing from the profile stops the build under set -e.
  APP_ID=$(read_profile com.apple.application-identifier)
  TEAM_ID=$(read_profile com.apple.developer.team-identifier)
  TIME_SENSITIVE=$(read_profile com.apple.developer.usernotifications.time-sensitive)
  [ "$TIME_SENSITIVE" = "true" ] || { echo "the profile does not grant Time Sensitive Notifications" >&2; exit 1; }
  BUNDLE_ID=$(/usr/libexec/PlistBuddy -c "Print :CFBundleIdentifier" "$APP/Contents/Info.plist")
  [ "$APP_ID" = "$TEAM_ID.$BUNDLE_ID" ] || { echo "the profile is for $APP_ID, not $TEAM_ID.$BUNDLE_ID" >&2; exit 1; }
  case "$IDENTITY" in
    *"($TEAM_ID)") ;;
    *) echo "the profile is for team $TEAM_ID, not $IDENTITY" >&2; exit 1 ;;
  esac
  cp "$TIPPI_PROVISION_PROFILE" "$APP/Contents/embedded.provisionprofile"
  ENTITLEMENTS=$(mktemp -d)/tippi.entitlements
  cp "$MAC/tippi.entitlements" "$ENTITLEMENTS"
  /usr/libexec/PlistBuddy \
    -c "Add :com.apple.application-identifier string $APP_ID" \
    -c "Add :com.apple.developer.team-identifier string $TEAM_ID" \
    -c "Add :com.apple.developer.usernotifications.time-sensitive bool true" \
    "$ENTITLEMENTS"
fi
sign --entitlements "$ENTITLEMENTS" "$APP"
codesign --verify --strict --deep "$APP"
echo "Built $APP ($VERSION, build $BUILD)"
