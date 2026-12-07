#!/bin/sh
set -e

DATA_PATH="${DATA_DIR:-/data}"

# If corporate internal CA certificates are mounted, trust them automatically for Git, Node.js, and OCR (Go)
if [ "$(id -u)" = "0" ]; then
  if [ -d "/certs" ] && [ -n "$(ls -A /certs/*.crt 2>/dev/null || true)" ]; then
    cp /certs/*.crt /usr/local/share/ca-certificates/ 2>/dev/null || true
    update-ca-certificates >/dev/null 2>&1 || true
  fi
  mkdir -p "$DATA_PATH"
  chown -R review:review "$DATA_PATH"
  exec gosu review "$@"
fi

mkdir -p "$DATA_PATH"
exec "$@"
