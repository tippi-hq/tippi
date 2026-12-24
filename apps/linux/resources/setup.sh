# tippi's one-time setup, run as root through pkexec (see src/setup.ts):
#   1. bubblewrap, which keeps agents' commands inside their project's folders
#   2. on Ubuntu 24.04 and later, leave for bubblewrap and the agents' Chrome to create a sandbox
#   3. a helper that wakes the computer for scheduled jobs
set -eu

if ! command -v bwrap >/dev/null; then
  if command -v apt-get >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get install -y bubblewrap || { apt-get update && apt-get install -y bubblewrap; }
  elif command -v dnf >/dev/null; then
    dnf install -y bubblewrap
  elif command -v zypper >/dev/null; then
    zypper --non-interactive install bubblewrap
  elif command -v pacman >/dev/null; then
    pacman -S --noconfirm --needed bubblewrap
  elif command -v apk >/dev/null; then
    apk add bubblewrap
  elif command -v xbps-install >/dev/null; then
    xbps-install -y bubblewrap
  else
    exit 20
  fi
fi

# Loads a profile. One that fails must not stay: tippi takes its file for a finished setup.
allow() {
  apparmor_parser -r "/etc/apparmor.d/$1" || { rm -f "/etc/apparmor.d/$1"; exit 1; }
}

restricted=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
if [ "$(cat "$restricted" 2>/dev/null || echo 0)" = 1 ] &&
  command -v apparmor_parser >/dev/null && ! grep -qrs '/usr/bin/bwrap' /etc/apparmor.d; then
  cat > /etc/apparmor.d/tippi-bwrap <<'PROFILE'
# Lets bubblewrap create the sandbox tippi's agents run commands in.
abi <abi/4.0>,
include <tunables/global>

profile tippi-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
  allow tippi-bwrap
fi
if [ "$(cat "$restricted" 2>/dev/null || echo 0)" = 1 ] && command -v apparmor_parser >/dev/null; then
  cat > /etc/apparmor.d/tippi-chrome <<'PROFILE'
# Lets the Chrome that tippi downloads create the sandbox it opens web pages in, as Ubuntu's own
# profile does for an installed Chrome. Agents' commands can't write to this folder.
abi <abi/4.0>,
include <tunables/global>

profile tippi-chrome @{HOME}/.local/share/tippi/browser/chrome/*/chrome/chrome flags=(unconfined) {
  userns,
  include if exists <local/chrome>
}
PROFILE
  allow tippi-chrome
fi

# Without systemd, or where the system is read-only, jobs run when the computer next wakes.
actions=/usr/share/polkit-1/actions
if command -v systemd-run >/dev/null && [ -w "$actions" ]; then
  mkdir -p /usr/local/libexec
  cat > /usr/local/libexec/tippi-wake <<'HELPER'
#!/bin/sh
# Wakes this computer for the next scheduled job of the user who asks: `tippi-wake <epoch
# seconds>`, or `tippi-wake off`. It can do nothing else. Run through pkexec.
set -eu
unit="tippi-wake-${PKEXEC_UID:?}"
time=${1-}
case $time in
  off) ;;
  '' | *[!0-9]*) exit 2 ;;
esac
systemctl stop "$unit.timer" 2>/dev/null || :
[ "$time" = off ] || systemd-run --quiet --collect --unit="$unit" --on-calendar="@$time" \
  --timer-property=WakeSystem=true --timer-property=AccuracySec=1s /bin/true
HELPER
  chmod 755 /usr/local/libexec/tippi-wake
  cat > "$actions/dev.tippi.wake.policy" <<'POLICY'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD polkit Policy Configuration 1.0//EN"
 "http://www.freedesktop.org/software/polkit/policyconfig-1.dtd">
<policyconfig>
  <vendor>tippi</vendor>
  <action id="dev.tippi.wake">
    <description>Wake the computer for a scheduled job</description>
    <message>tippi wants to wake this computer for a scheduled job</message>
    <defaults>
      <allow_any>no</allow_any>
      <allow_inactive>yes</allow_inactive>
      <allow_active>yes</allow_active>
    </defaults>
    <annotate key="org.freedesktop.policykit.exec.path">/usr/local/libexec/tippi-wake</annotate>
  </action>
</policyconfig>
POLICY
fi
