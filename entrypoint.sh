#!/bin/sh
set -e
PUID="${PUID:-99}"
PGID="${PGID:-100}"
chown -R "$PUID:$PGID" "$DATA_DIR"
exec su-exec "$PUID:$PGID" node server.js
