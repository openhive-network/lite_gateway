#!/usr/bin/env bash
# shellcheck source-path=SCRIPTDIR/..
# Runs the named checks of one AIDEV verification slot and writes junit under
# test-results/<suite>/, the per-test evidence AIDEV reads from the binding's
# `artifacts:` path; the exit code is the verdict. See .aidev/README.md.
#
#   .aidev/run-checks.sh <suite> <step>...
#
# Steps:
#   unit    vitest over packages/*/lib and service/test, without the db
#           integration test (no database): unit.xml
#   static  eslint, prettier --check, tsc (every workspace package), shellcheck: static.xml
#   coverage
#           the unit step's file set under v8 coverage: coverage.xml, and
#           cobertura-coverage.xml over packages/lite-account/lib and service/src
#   db      db/install_app.sh into the stack's PostgreSQL, then
#           service/test/db.integration.test.ts against it: db.xml
#
# The suites run in the image of .aidev/runtime/Dockerfile under `--network none`
# (the `db` step on the stack's network), so node_modules is installed offline
# from the pnpm store baked into that image.
set -euo pipefail

cd "$(dirname "$0")/.."

if [ $# -lt 2 ]; then
    echo "usage: $0 <suite> <step>..." >&2
    exit 2
fi
suite="$1"
shift
out="$PWD/test-results/$suite"

# Last-run-wins: a report left by an earlier run must not be read as this one's.
rm -rf "$out"
mkdir -p "$out"

# shellcheck source=.aidev/pnpm-deps.sh
source .aidev/pnpm-deps.sh

xml_escape() {
    sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

# One <testcase> per command; a failure carries the tail of the command's log.
cases=""
failed=0
total=0
run_case() {
    local name="$1"
    shift
    local log="$out/$name.log" start elapsed
    echo "== $name: $*" >&2
    start=$(date +%s)
    total=$((total + 1))
    if "$@" >"$log" 2>&1 < /dev/null; then
        elapsed=$(($(date +%s) - start))
        cases+="  <testcase classname=\"static\" name=\"$name\" time=\"$elapsed\"/>"$'\n'
        tail -n 5 "$log" >&2
        return 0
    fi
    elapsed=$(($(date +%s) - start))
    failed=$((failed + 1))
    cat "$log" >&2
    cases+="  <testcase classname=\"static\" name=\"$name\" time=\"$elapsed\"><failure message=\"$name failed\">$(tail -n 60 "$log" | xml_escape)</failure></testcase>"$'\n'
    return 1
}

# vitest over the unit file set, junit into $out/<name>.xml; further args go to vitest.
vitest_unit() {
    local name="$1"
    shift
    # The db step owns this file; run here it would only report its cases as
    # skipped under the same test ids, hiding whether the db step ran them.
    pnpm exec vitest run --exclude service/test/db.integration.test.ts \
        --reporter=default --reporter=junit --outputFile.junit="$out/$name.xml" "$@"
}

step_unit() {
    vitest_unit unit
}

step_coverage() {
    # The reports share $out with the other steps' junit, which a clean would delete.
    vitest_unit coverage \
        --coverage.enabled --coverage.provider=v8 \
        --coverage.include='packages/lite-account/lib/**' --coverage.include='service/src/**' \
        --coverage.reporter=text-summary --coverage.reporter=cobertura \
        --coverage.reportsDirectory="$out" --coverage.clean=false
}

step_static() {
    local status=0
    run_case eslint pnpm lint || status=1
    run_case prettier pnpm format || status=1
    run_case typecheck pnpm typecheck || status=1
    # The files CI's lint_bash_scripts checks.
    local -a scripts
    mapfile -t scripts < <(find . -name .git -prune -o -name node_modules -prune -o -type f -name '*.sh' -print | sort)
    run_case shellcheck shellcheck "${scripts[@]}" || status=1
    printf '<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="static" tests="%d" failures="%d">\n%s</testsuite>\n' \
        "$total" "$failed" "$cases" > "$out/static.xml"
    return "$status"
}

step_db() {
    local host="${LITE_GATEWAY_TEST_PG_HOST:-}"
    if [ -z "$host" ]; then
        echo "db: LITE_GATEWAY_TEST_PG_HOST is unset; this step needs the stack of .aidev/test-stack.compose.yml" >&2
        return 1
    fi
    local admin="postgresql://haf_admin@$host:5432/haf_block_log"
    # A bare PostgreSQL has no HAF role groups; create the one the installer attaches to (as CI's test_db).
    psql "$admin" -v ON_ERROR_STOP=on -c \
        "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hive_applications_group') THEN CREATE ROLE hive_applications_group; END IF; END \$\$;"
    bash db/install_app.sh --postgres-url="$admin"
    LITE_GATEWAY_TEST_DB_URL="$admin" pnpm exec vitest run service/test/db.integration.test.ts \
        --reporter=default --reporter=junit --outputFile.junit="$out/db.xml"
}

status=0
for step in "$@"; do
    case "$step" in
        unit) step_unit || status=1 ;;
        static) step_static || status=1 ;;
        db) step_db || status=1 ;;
        coverage) step_coverage || status=1 ;;
        *)
            echo "unknown step: $step" >&2
            status=1
            ;;
    esac
done
exit "$status"
