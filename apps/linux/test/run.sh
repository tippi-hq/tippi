#!/bin/sh
# Runs the app tests with a screen and a session bus of their own, and no keyring.
export LANG=C.UTF-8 XDG_RUNTIME_DIR=$(mktemp -d) LIBGL_ALWAYS_SOFTWARE=1 GSK_RENDERER=cairo
unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME
conf="$XDG_RUNTIME_DIR/bus.conf"
# No service folders: nothing real, such as a keyring, starts when asked for.
cat > "$conf" <<'CONF'
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/>
  </policy>
</busconfig>
CONF
exec xvfb-run -a -s '-screen 0 1400x950x24 -noreset' dbus-run-session --config-file="$conf" -- \
  vitest run --config test/vitest.app.config.ts "$@"
