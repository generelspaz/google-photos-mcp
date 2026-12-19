#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

set -a
if [[ -f "$ROOT/.env" ]]; then
  # shellcheck disable=SC1091
  source "$ROOT/.env"
fi
set +a

# Ignore unexpanded ${VAR} placeholders passed by MCP hosts
for var in \
  GOOGLE_PHOTOS_CLIENT_ID \
  GOOGLE_PHOTOS_CLIENT_SECRET \
  GOOGLE_PHOTOS_CLIENT_ID_FILE \
  GOOGLE_PHOTOS_CLIENT_SECRET_FILE \
  GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE \
  GOOGLE_PHOTOS_TOKEN_FILE \
  GOOGLE_PHOTOS_DOWNLOAD_DIR \
  GOOGLE_PHOTOS_OAUTH_PORT
do
  val="${!var:-}"
  if [[ "$val" =~ ^\$\{[A-Z0-9_]+\}$ ]]; then
    unset "$var"
  fi
done

if [[ -z "${GOOGLE_PHOTOS_CLIENT_ID:-}" && -n "${GOOGLE_PHOTOS_CLIENT_ID_FILE:-}" && -f "$GOOGLE_PHOTOS_CLIENT_ID_FILE" ]]; then
  GOOGLE_PHOTOS_CLIENT_ID="$(tr -d '\r\n' < "$GOOGLE_PHOTOS_CLIENT_ID_FILE")"
  export GOOGLE_PHOTOS_CLIENT_ID
fi

if [[ -z "${GOOGLE_PHOTOS_CLIENT_SECRET:-}" && -n "${GOOGLE_PHOTOS_CLIENT_SECRET_FILE:-}" && -f "$GOOGLE_PHOTOS_CLIENT_SECRET_FILE" ]]; then
  GOOGLE_PHOTOS_CLIENT_SECRET="$(tr -d '\r\n' < "$GOOGLE_PHOTOS_CLIENT_SECRET_FILE")"
  export GOOGLE_PHOTOS_CLIENT_SECRET
fi

exec "$@"
