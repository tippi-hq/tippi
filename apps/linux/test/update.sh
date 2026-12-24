#!/bin/sh
# Installs an older AppImage and updates it from a feed on this computer. Needs a screen.
#   Usage: test/update.sh, after `pnpm build`, with the keys of the engine's test/update-key.mjs
set -eu
linux=$(cd "$(dirname "$0")/.." && pwd)
arch=$(uname -m)
built="$linux/build/tippi-$arch.AppImage"
export UPDATES_URL=http://127.0.0.1:38210/
export TIPPI_UPDATES_URL=$UPDATES_URL
home=$(mktemp -d)
trap 'pkill -f "$home" || :; cat "$home/state/tippi/engine.log" || :' EXIT

TIPPI_BUILD=1 "$linux/scripts/appimage.sh"
cp "$built" "$home/My tippi.AppImage"
TIPPI_BUILD=4 "$linux/scripts/appimage.sh"
printf '#!/bin/sh\nexit 1\n' > "$home/broken.AppImage"

# As its own user would have it, but nothing of theirs.
export HOME="$home" XDG_DATA_HOME="$home/data" XDG_STATE_HOME="$home/state" XDG_CONFIG_HOME="$home/config"
export XDG_CACHE_HOME="$home/cache" APPIMAGE_EXTRACT_AND_RUN=1 TMPDIR="$home"
mkdir -p "$home/data/tippi"
touch "$home/data/tippi/setup-asked"
case $arch in x86_64) system=linux-x64 ;; *) system=linux-arm64 ;; esac
node "$linux/../engine/test/update-app.mjs" "$system" "$linux/build/AppDir/app" "$built" \
  "$home/broken.AppImage" -- "$home/My tippi.AppImage"
