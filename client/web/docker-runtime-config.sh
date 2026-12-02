#!/bin/sh
# Generate config.js from the container's runtime environment.
#
# Usage: docker-runtime-config.sh [output-file]
#
# Deployment values live here (and in the CD env bundle), never in the image.
# Empty/unset variables are omitted so src/lib/config.ts falls back to the Vite
# build defaults. Values are JSON-escaped; shell evaluation is never used.
set -eu

output=${1:-/output/config.js}
tmp="${output}.tmp.$$"
trap 'rm -f "$tmp"' EXIT HUP INT TERM

json_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'
}

has_control_character() {
  # grep treats newlines as record separators, so match that one explicitly.
  case "$1" in
    *'
'*) return 0 ;;
  esac
  printf '%s' "$1" | LC_ALL=C grep -q '[[:cntrl:]]'
}

sep=
emit() {
  key=$1
  name=$2
  value=$(printenv "$name" 2>/dev/null || true)
  [ -n "$value" ] || return 0
  if has_control_character "$value"; then
    echo "runtime-config: $name contains a control character" >&2
    exit 1
  fi
  escaped=$(json_escape "$value")
  printf '%s\n  "%s": "%s"' "$sep" "$key" "$escaped"
  sep=,
}

mkdir -p "$(dirname "$output")"
{
  printf 'window.__MAILSTR_CONFIG__ = {'
  emit apiBaseUrl VITE_API_BASE_URL
  emit wsBaseUrl VITE_WS_BASE_URL
  emit apiCanonicalBaseUrl VITE_API_CANONICAL_BASE_URL
  emit mailDomain VITE_MAIL_DOMAIN
  emit mailsUrl VITE_MAILS_URL
  emit bridgeDomain VITE_BRIDGE_DOMAIN
  emit pgpKeyserver VITE_PGP_KEYSERVER
  printf '\n};\n'
} > "$tmp"
mv "$tmp" "$output"
