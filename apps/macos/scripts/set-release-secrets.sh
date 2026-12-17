#!/bin/sh
# Store the Mac release signing secrets in the repo's "release" environment, straight from files,
# so no value is typed, pasted or printed.
#
#   set-release-secrets.sh <folder> [owner/repo]
#
# The folder holds:
#   *.p12             the Developer ID Application certificate with its private key
#   p12-password      the password that opens the .p12
#   AuthKey_<ID>.p8   an App Store Connect API key; <ID> is its key ID
#   issuer-id         optional: the API issuer ID. Asked for when missing.
#   *.provisionprofile  optional: a Developer ID profile for dev.tippi.mac with Time Sensitive
#                     Notifications, so approvals and errors can break through Focus.
set -eu

DIR=${1:?usage: set-release-secrets.sh <folder> [owner/repo]}
REPO=${2:-tippi-hq/tippi}
ENVIRONMENT=release

only() {
  # Exactly one file matching the pattern, or stop.
  pattern=$1
  # shellcheck disable=SC2086 # The pattern is meant to expand.
  set -- $pattern
  if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    echo "Expected exactly one $pattern file in $DIR" >&2
    exit 1
  fi
  echo "$1"
}

cd "$DIR"
P12=$(only '*.p12')
P8=$(only 'AuthKey_*.p8')
test -f p12-password || { echo "Missing p12-password in $DIR" >&2; exit 1; }
KEY_ID=${P8#AuthKey_}
KEY_ID=${KEY_ID%.p8}

# A wrong password should fail here, not in a release run. macOS's openssl reads the older .p12
# format; OpenSSL 3 and later need -legacy for it.
openssl pkcs12 -in "$P12" -passin file:p12-password -noout 2>/dev/null ||
  openssl pkcs12 -legacy -in "$P12" -passin file:p12-password -noout 2>/dev/null || {
  echo "p12-password does not open $P12" >&2
  exit 1
}
grep -q 'BEGIN PRIVATE KEY' "$P8" || { echo "$P8 is not a private key" >&2; exit 1; }

if [ -f issuer-id ]; then
  ISSUER_ID=$(tr -d '[:space:]' < issuer-id)
else
  printf 'App Store Connect issuer ID: '
  read -r ISSUER_ID
fi
echo "$ISSUER_ID" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || {
  echo "That issuer ID doesn't look like xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" >&2
  exit 1
}

set_secret() { gh secret set "$1" --repo "$REPO" --env "$ENVIRONMENT"; }
base64 -i "$P12" | set_secret MACOS_CERTIFICATE_P12
set_secret MACOS_CERTIFICATE_PASSWORD < p12-password
set_secret APPLE_API_KEY_P8 < "$P8"
printf '%s' "$KEY_ID" | set_secret APPLE_API_KEY_ID
printf '%s' "$ISSUER_ID" | set_secret APPLE_API_ISSUER_ID
# The profile is optional, but two would leave which one ships to chance.
if ls ./*.provisionprofile >/dev/null 2>&1; then
  base64 -i "$(only '*.provisionprofile')" | set_secret MACOS_PROVISION_PROFILE
fi

echo "Set in $REPO, environment $ENVIRONMENT:"
gh secret list --repo "$REPO" --env "$ENVIRONMENT"
