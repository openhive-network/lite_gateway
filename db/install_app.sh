#! /bin/bash
# Install the lite_gateway service schema into a HAF database and grant the service role
# what it needs: its own schema (lite_gateway, NOT a HAF context) plus read access to the
# lite_account / lite_posts app schemas it joins against. Idempotent: migrations already
# recorded in lite_gateway.schema_migrations are skipped.
#
# Run as haf_admin (like every other app installer in the haf_api_node stack).
set -e
set -o pipefail

SCRIPTPATH="$( cd -- "$(dirname "$0")" >/dev/null 2>&1 || exit 1; pwd -P )"

print_help () {
    echo "Usage: $0 [OPTION[=VALUE]]..."
    echo "  --host=VALUE              PostgreSQL host (default: haf)"
    echo "  --port=NUMBER             PostgreSQL port (default: 5432)"
    echo "  --postgres-url=URL        Full PostgreSQL URL (overrides host/port)"
    echo "  --service-role=NAME       DB role the service connects as (default: lite_gateway_owner)"
    echo "  --help"
}

POSTGRES_USER=${POSTGRES_USER:-"haf_admin"}
POSTGRES_HOST=${POSTGRES_HOST:-"haf"}
POSTGRES_PORT=${POSTGRES_PORT:-5432}
POSTGRES_URL=${POSTGRES_URL:-""}
SERVICE_ROLE=${SERVICE_ROLE:-"lite_gateway_owner"}
SCHEMA="lite_gateway"

while [ $# -gt 0 ]; do
  case "$1" in
    --host=*)         POSTGRES_HOST="${1#*=}" ;;
    --port=*)         POSTGRES_PORT="${1#*=}" ;;
    --postgres-url=*) POSTGRES_URL="${1#*=}" ;;
    --service-role=*) SERVICE_ROLE="${1#*=}" ;;
    --help)           print_help; exit 0 ;;
    *) echo "ERROR: '$1' is not a valid option"; print_help; exit 1 ;;
  esac
  shift
done

POSTGRES_ACCESS=${POSTGRES_URL:-"postgresql://$POSTGRES_USER@$POSTGRES_HOST:$POSTGRES_PORT/haf_block_log?application_name=lite_gateway_install"}

echo "Installing ${SCHEMA} (service role '${SERVICE_ROLE}')..."

# The service role: a HAF "application" role so it can read hive.* views (hive.accounts_view
# for L1 name collisions, hive.blocks_view / hafd.contexts for sync status).
psql "$POSTGRES_ACCESS" -v ON_ERROR_STOP=on <<SQL
SELECT format('CREATE ROLE %I WITH LOGIN INHERIT IN ROLE hive_applications_group', '${SERVICE_ROLE}')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SERVICE_ROLE}') \gexec
SQL

psql "$POSTGRES_ACCESS" -v ON_ERROR_STOP=on -c "CREATE SCHEMA IF NOT EXISTS ${SCHEMA};"

for migration in "${SCRIPTPATH}"/migrations/*.sql; do
  version="$(basename "$migration" .sql)"
  applied="$(psql "$POSTGRES_ACCESS" -tAc "SELECT 1 FROM ${SCHEMA}.schema_migrations WHERE version = '${version}'" 2>/dev/null || true)"
  if [ "$applied" = "1" ]; then
    echo "  ${version}: already applied"
    continue
  fi
  echo "  ${version}: applying"
  psql "$POSTGRES_ACCESS" -v ON_ERROR_STOP=on -1 -f "$migration"
done

echo "Granting the service role its access..."
# Read-only on the app schemas the service joins against; a database where an app is not
# installed yet simply gets no grant for it (the service reports that in /health).
# l2.resolve_authority runs as its caller (it is not SECURITY DEFINER), so the service role
# also reads what it and lite_account's resolver read: the resolver registry, the context
# views, the L1 authorities an account member may name, and executes those functions.
psql "$POSTGRES_ACCESS" -v ON_ERROR_STOP=on <<SQL
GRANT USAGE ON SCHEMA ${SCHEMA} TO "${SERVICE_ROLE}";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${SCHEMA} TO "${SERVICE_ROLE}";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${SCHEMA} TO "${SERVICE_ROLE}";
SELECT format('GRANT USAGE ON SCHEMA %I TO %I', split_part(obj, '.', 1), '${SERVICE_ROLE}')
FROM unnest(ARRAY['lite_account.lite_accounts', 'lite_account.lite_authority_threshold', 'lite_account.lite_authority_key', 'lite_account.lite_authority_account', 'lite_account.lite_key_types', 'lite_posts.bridge_gates', 'lite_posts.bridge_posts', 'lite_posts.attested_posts', 'lite_posts.reward_totals', 'lite_account.blocks_view', 'l2.resolver_registry', 'l2.authority_threshold', 'l2.authority_key', 'l2.authority_account', 'l2.accounts_view']) AS obj
WHERE to_regclass(obj) IS NOT NULL \gexec
SELECT format('GRANT SELECT ON %s TO %I', obj, '${SERVICE_ROLE}')
FROM unnest(ARRAY['lite_account.lite_accounts', 'lite_account.lite_authority_threshold', 'lite_account.lite_authority_key', 'lite_account.lite_authority_account', 'lite_account.lite_key_types', 'lite_posts.bridge_gates', 'lite_posts.bridge_posts', 'lite_posts.attested_posts', 'lite_posts.reward_totals', 'lite_account.blocks_view', 'l2.resolver_registry', 'l2.authority_threshold', 'l2.authority_key', 'l2.authority_account', 'l2.accounts_view']) AS obj
WHERE to_regclass(obj) IS NOT NULL \gexec
SELECT format('GRANT EXECUTE ON FUNCTION %s TO %I', p.oid::regprocedure, '${SERVICE_ROLE}')
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE (n.nspname, p.proname) IN (('l2', 'resolve_authority'), ('l2', 'check_authority'), ('lite_account', 'lite_resolve'), ('lite_account', 'block_time')) \gexec
SQL

echo "${SCHEMA} installed."
