#!/bin/sh
# Runs inside a bare system of each Linux family, as root: sets tippi up as the admin prompt would,
# then starts the AppImage as an ordinary user and waits for its page.
#   Usage: test/smoke.sh <AppImage>
set -eu
appimage=$1
here=$(cd "$(dirname "$0")" && pwd)

if command -v apt-get >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq xvfb xauth dbus-x11 libegl1 libgl1 libgles2 libgbm1 libfontconfig1 \
    libharfbuzz0b libasound2* fonts-dejavu-core curl >/dev/null
elif command -v dnf >/dev/null; then
  dnf install -y -q xorg-x11-server-Xvfb xorg-x11-xauth dbus-x11 mesa-libEGL mesa-libGL mesa-libgbm \
    libglvnd-gles mesa-dri-drivers fontconfig harfbuzz dejavu-sans-fonts procps-ng util-linux curl >/dev/null
elif command -v zypper >/dev/null; then
  zypper --non-interactive --quiet install xorg-x11-server-Xvfb xvfb-run xauth dbus-1-daemon \
    Mesa-libEGL1 Mesa-libGL1 Mesa-libGLESv2-2 libgbm1 Mesa-dri fontconfig libharfbuzz0 \
    dejavu-fonts procps util-linux gzip curl >/dev/null
elif command -v pacman >/dev/null; then
  pacman -Syu --noconfirm --quiet xorg-server-xvfb xorg-xauth dbus mesa libglvnd fontconfig \
    harfbuzz ttf-dejavu procps-ng curl >/dev/null
fi

useradd -m tester
PKEXEC_UID=$(id -u tester) sh "$here/../resources/setup.sh"
command -v bwrap

# Everything the AppImage carries finds what it links, here or in the AppImage.
(cd /tmp && "$appimage" --appimage-extract >/dev/null)
missing=$(find /tmp/squashfs-root -type f \( -name '*.so*' -o -name '*.node' -o -perm -u+x \) \
  -exec ldd {} \; 2>/dev/null | grep 'not found' | sort | uniq -c || :)
rm -rf /tmp/squashfs-root
if [ -n "$missing" ]; then
  echo "Missing libraries:"
  echo "$missing"
fi

cat > /tmp/start.sh <<'START'
export HOME=/home/tester LIBGL_ALWAYS_SOFTWARE=1 APPIMAGE_EXTRACT_AND_RUN=1
export XDG_RUNTIME_DIR=$(mktemp -d)
mkdir -p "$HOME/.local/share/tippi"
touch "$HOME/.local/share/tippi/setup-asked"
"$1" > /tmp/app.log 2>&1 &
app=$!
log="$HOME/.local/state/tippi/engine.log"
for _ in $(seq 60); do
  sleep 1
  kill -0 "$app" || break
  # The page asks the engine for what it shows once WebKit has drawn it.
  if grep -q engine.ready "$log" 2>/dev/null && pgrep WebKitWebProces >/dev/null; then
    sleep 5
    kill -0 "$app" && pgrep WebKitWebProces >/dev/null && echo "tippi runs" && exit 0
  fi
done
echo "tippi didn't start"
cat /tmp/app.log "$log"
exit 1
START
chmod 644 /tmp/start.sh
su tester -c "xvfb-run -a dbus-run-session -- sh /tmp/start.sh '$appimage'"
