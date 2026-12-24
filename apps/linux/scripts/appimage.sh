#!/bin/sh
# Builds the AppImage: the staged app, and the GTK, WebKitGTK and GJS it runs on, taken from this
# system. Build on the oldest Ubuntu tippi supports, because its glibc is the oldest the AppImage
# runs on.
#   Usage: scripts/appimage.sh, after `pnpm build` at the top of the repo. Result: build/tippi-<arch>.AppImage
#   Needs: patchelf, squashfs-tools, librsvg2-bin, glib2-dev, a C compiler, and the packages in
#   .github/workflows/linux-app.yml.
set -eu

LINUX=$(cd "$(dirname "$0")/.." && pwd)
ARCH=$(uname -m)
SYS="/usr/lib/$ARCH-linux-gnu"
APPDIR="$LINUX/build/AppDir"
LIB="$APPDIR/usr/lib"
OUT="$LINUX/build/tippi-$ARCH.AppImage"
# Every file taken from this system, for its licence notices.
BUNDLED="$LINUX/build/bundled.txt"

# What starts the AppImage on the user's system, pinned (github.com/AppImage/type2-runtime, MIT).
RUNTIME_TAG=20251108
case $ARCH in
  x86_64) RUNTIME_SHA=2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d ;;
  aarch64) RUNTIME_SHA=00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444 ;;
  *) echo "tippi has no AppImage for $ARCH" >&2; exit 1 ;;
esac

rm -rf "$APPDIR" "$OUT" "$BUNDLED"
mkdir -p "$LIB" "$APPDIR/usr/bin" "$APPDIR/usr/share/schemas"
node "$LINUX/scripts/stage.mjs" "$APPDIR/app"

# Libraries every desktop has, and that must match its own drivers, C library or display server.
system_library() {
  case $1 in
    ld-linux* | libc.so* | libm.so* | libdl.so* | libpthread.so* | librt.so* | libresolv.so* | \
    libanl.so* | libutil.so* | libBrokenLocale.so* | \
    libGL.so* | libGLX.so* | libEGL.so* | libGLESv2.so* | libOpenGL.so* | libGLdispatch.so* | \
    libgbm.so* | libdrm.so* | libdrm_* | libva*.so* | libvulkan.so* | \
    libX11.so* | libX11-xcb.so* | libxcb.so* | libxcb-dri* | libwayland-client.so* | \
    libstdc++.so* | libgcc_s.so* | \
    libfontconfig.so* | libfreetype.so* | libharfbuzz.so* | libz.so* | libexpat.so* | \
    libasound.so* | libpulse* | libpipewire* | libsystemd.so* | libudev.so*) true ;;
    *) false ;;
  esac
}

# The GPL libraries others link, and what only they need: resources/no-gpl.c takes their place.
gpl_library() {
  case $1 in
    libreadline.so.8 | libtinfo.so* | libjbig.so.0 | liblzo2.so.2) true ;;
    *) false ;;
  esac
}

# Copies one file from this system.
take() {
  install -D -m "$3" "$(readlink -f "$1")" "$2"
  echo "$1" >> "$BUNDLED"
}

# Copies a library or program and everything it links, once each.
bundle() {
  from=$1
  to=$2
  [ -e "$to" ] && return
  take "$from" "$to" 755
  for needed in $(ldd "$from" | awk '$3 ~ /^\// { print $3 }'); do
    name=$(basename "$needed")
    if system_library "$name" || gpl_library "$name" || [ -e "$LIB/$name" ]; then continue; fi
    take "$needed" "$LIB/$name" 755
  done
}

bundle /usr/bin/gjs "$APPDIR/usr/bin/gjs"
bundle /usr/bin/xdg-dbus-proxy "$APPDIR/usr/bin/xdg-dbus-proxy"
for library in libgtk-4.so.1 libwebkitgtk-6.0.so.4 libsecret-1.so.0 libsoup-3.0.so.0; do
  bundle "$SYS/$library" "$LIB/$library"
done
cp -r "$SYS/webkitgtk-6.0" "$LIB/webkitgtk-6.0"
rm -f "$LIB/webkitgtk-6.0/MiniBrowser"
for helper in WebKitWebProcess WebKitNetworkProcess WebKitGPUProcess; do
  [ -e "$SYS/webkitgtk-6.0/$helper" ] || continue
  rm "$LIB/webkitgtk-6.0/$helper"
  bundle "$SYS/webkitgtk-6.0/$helper" "$LIB/webkitgtk-6.0/$helper"
done
# HTTPS, for web pages agents make that load something from the internet.
bundle "$SYS/gio/modules/libgiognutls.so" "$LIB/gio-modules/libgiognutls.so"
# Sound and video in previews: only the formats whose plugins tippi may ship.
for plugin in coreelements app playback typefindfunctions audioconvert audioresample volume \
  videoconvertscale videoconvert videoscale autodetect pulseaudio isomp4 matroska wavparse ogg \
  vorbis opus opusparse vpx mpg123 audioparsers audiofx gio; do
  file="$SYS/gstreamer-1.0/libgst$plugin.so"
  [ ! -e "$file" ] || bundle "$file" "$LIB/gstreamer-1.0/libgst$plugin.so"
done
for library in libreadline.so.8 libjbig.so.0 liblzo2.so.2; do
  cc -shared -fPIC -Os -Wl,-soname,"$library" -o "$LIB/$library" "$LINUX/resources/no-gpl.c"
done

# The type descriptions GJS reads to call each library.
types() {
  [ -e "$LIB/girepository-1.0/$1.typelib" ] && return
  take "$SYS/girepository-1.0/$1.typelib" "$LIB/girepository-1.0/$1.typelib" 644
  # Each names the ones it needs, as Gdk-4.0|Gsk-4.0.
  for needed in $(strings "$SYS/girepository-1.0/$1.typelib" |
    grep -m 1 -E '^[A-Za-z0-9]+-[0-9.]+(\|[A-Za-z0-9]+-[0-9.]+)*$' | tr '|' ' '); do
    types "$needed"
  done
}
for library in Gtk-4.0 WebKit-6.0 Secret-1 Soup-3.0; do types "$library"; done
# GJS itself uses these. Newer GLibs keep part of Gio in GioUnix.
for library in GIRepository-2.0 GioUnix-2.0; do
  [ ! -e "$SYS/girepository-1.0/$library.typelib" ] || types "$library"
done
take "$SYS/gjs/girepository-1.0/GjsPrivate-1.0.typelib" "$LIB/girepository-1.0/GjsPrivate-1.0.typelib" 644
for schema in /usr/share/glib-2.0/schemas/org.gtk.gtk4.*.xml; do
  take "$schema" "$APPDIR/usr/share/schemas/$(basename "$schema")" 644
done
glib-compile-schemas "$APPDIR/usr/share/schemas"
rm "$APPDIR"/usr/share/schemas/*.xml

# Each library finds the others beside it, wherever the AppImage is mounted.
find "$APPDIR/usr" -type f | while read -r file; do
  case $(head -c 4 "$file" | od -An -c | tr -d ' ') in 177ELF) ;; *) continue ;; esac
  strip --strip-unneeded "$file"
  path=$(realpath --relative-to="$(dirname "$file")" "$LIB")
  patchelf --set-rpath "\$ORIGIN/$path" "$file"
done
# WebKit starts its helpers by the paths they had on this system. Relative paths of the same length,
# padded with slashes, start the ones in the AppImage: AppRun runs in its usr folder.
use_own() {
  FROM=$1 TO=$2 perl -0777 -pi -e '
    BEGIN { ($from, $to) = @ENV{"FROM", "TO"} }
    $pad = "." . "/" x (length($from) - length($to) - 1);
    s{\Q$from\E}{$pad$to}g or die "WebKit no longer names $from";
  ' "$LIB/libwebkitgtk-6.0.so.4"
}
use_own "$SYS/webkitgtk-6.0" lib/webkitgtk-6.0
use_own /usr/bin/bwrap bin/bwrap
use_own /usr/bin/xdg-dbus-proxy bin/xdg-dbus-proxy
cp "$LINUX/resources/webkit-bwrap" "$APPDIR/usr/bin/bwrap"

node "$LINUX/scripts/notices.mjs" "$BUNDLED" "$APPDIR/usr/share/licenses"

cp "$LINUX/resources/AppRun" "$APPDIR/AppRun"
cp "$LINUX/resources/dev.tippi.tippi.desktop" "$APPDIR/"
cp "$APPDIR/app/icons/dev.tippi.tippi.png" "$APPDIR/dev.tippi.tippi.png"
ln -s dev.tippi.tippi.png "$APPDIR/.DirIcon"

curl -fsSL -o "$LINUX/build/runtime" \
  "https://github.com/AppImage/type2-runtime/releases/download/$RUNTIME_TAG/runtime-$ARCH"
echo "$RUNTIME_SHA  $LINUX/build/runtime" | sha256sum -c --quiet
mksquashfs "$APPDIR" "$LINUX/build/app.squashfs" -root-owned -noappend -comp zstd -quiet -no-progress
cat "$LINUX/build/runtime" "$LINUX/build/app.squashfs" > "$OUT"
rm "$LINUX/build/runtime" "$LINUX/build/app.squashfs"
chmod +x "$OUT"
echo "Built $OUT ($(du -m "$OUT" | cut -f1) MB)"
