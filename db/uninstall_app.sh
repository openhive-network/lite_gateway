#! /bin/bash
# Drop the lite_gateway schema (service state only; nothing on chain or in the HAF apps
# is touched). The service role is kept: other objects may be granted to it.
set -e
set -o pipefail

POSTGRES_USER=${POSTGRES_USER:-"haf_admin"}
POSTGRES_HOST=${POSTGRES_HOST:-"haf"}
POSTGRES_PORT=${POSTGRES_PORT:-5432}
POSTGRES_URL=${POSTGRES_URL:-""}

while [ $# -gt 0 ]; do
  case "$1" in
    --host=*)         POSTGRES_HOST="${1#*=}" ;;
    --port=*)         POSTGRES_PORT="${1#*=}" ;;
    --postgres-url=*) POSTGRES_URL="${1#*=}" ;;
    *) echo "ERROR: '$1' is not a valid option"; exit 1 ;;
  esac
  shift
done

POSTGRES_ACCESS=${POSTGRES_URL:-"postgresql://$POSTGRES_USER@$POSTGRES_HOST:$POSTGRES_PORT/haf_block_log?application_name=lite_gateway_uninstall"}
psql "$POSTGRES_ACCESS" -v ON_ERROR_STOP=on -c "DROP SCHEMA IF EXISTS lite_gateway CASCADE;"
echo "lite_gateway removed."
