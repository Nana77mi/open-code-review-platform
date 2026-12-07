#!/bin/sh
set -e

# If corporate internal CA certificates are mounted, trust them automatically for Git & OCR (Go) & Node
if [ -d "/certs" ] && [ -n "$(ls -A /certs/*.crt 2>/dev/null || true)" ]; then
  cp /certs/*.crt /usr/local/share/ca-certificates/ 2>/dev/null || true
  update-ca-certificates >/dev/null 2>&1 || true
fi

mkdir -p "${DATA_DIR:-/data}"
exec "$@"
