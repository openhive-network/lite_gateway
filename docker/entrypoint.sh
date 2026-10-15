#!/bin/bash
set -euo pipefail

case "${1:-serve}" in
  serve)
    exec node /app/dist/index.mjs
    ;;
  install_app)
    shift
    exec /app/db/install_app.sh "$@"
    ;;
  uninstall_app)
    shift
    exec /app/db/uninstall_app.sh "$@"
    ;;
  *)
    exec "$@"
    ;;
esac
