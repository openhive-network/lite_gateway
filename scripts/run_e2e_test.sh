#!/bin/bash
# Run the gateway end-to-end test (tests/e2e/test_lite_gateway.py) under the HAF test-tools
# harness, inside a testnet HAF container: hived + HAF + the four apps + the gateway itself.
#
# The gateway under test is taken from a built image (its /app tree: dist/, db/, node_modules/)
# and run with the container's Node.js, so the test exercises exactly what ships.
#
# Env:
#   HAF_TESTNET_IMAGE   (required) testnet HAF image with the l2 crypto functions
#   HAF_SRC_DIR         (required) HAF checkout (provides tests/integration/haf-local-tools)
#   L2_FRAMEWORK_DIR    (required) l2_framework checkout
#   LITE_ACCOUNT_DIR    (required) lite_account checkout
#   LITE_POSTS_DIR      (required) lite_posts checkout
#   REPUTATION_TRACKER_DIR (required) reputation_tracker checkout (installed before lite_posts)
#   LITE_GATEWAY_IMAGE  (default: build this checkout as lite_gateway:e2e) gateway image under test
#   NODE_VERSION        (required when building) hive/common-ci-configuration's NODE_IMAGE_VERSION
#   LITE_GATEWAY_DIR    (default: repo root of this script)
#   KEEP_CONTAINER      (optional) if set, don't remove the container on exit
#   LITE_ACCOUNT_APP_ID / LITE_POSTS_APP_ID (optional) run in a separate on-chain namespace
set -euo pipefail

SCRIPTPATH="$( cd -- "$(dirname "$0")" >/dev/null 2>&1 ; pwd -P )"
LITE_GATEWAY_DIR="${LITE_GATEWAY_DIR:-$(cd "${SCRIPTPATH}/.." && pwd)}"
: "${HAF_TESTNET_IMAGE:?set HAF_TESTNET_IMAGE to a testnet HAF image with the l2 crypto functions}"
: "${HAF_SRC_DIR:?set HAF_SRC_DIR to a HAF checkout (for tests/integration/haf-local-tools)}"
: "${L2_FRAMEWORK_DIR:?set L2_FRAMEWORK_DIR to an l2_framework checkout}"
: "${LITE_ACCOUNT_DIR:?set LITE_ACCOUNT_DIR to a lite_account checkout}"
: "${LITE_POSTS_DIR:?set LITE_POSTS_DIR to a lite_posts checkout}"
: "${REPUTATION_TRACKER_DIR:?set REPUTATION_TRACKER_DIR to a reputation_tracker checkout}"

CONTAINER="${CONTAINER_NAME:-lite-gateway-e2e-$$}"
# under the repo (not /tmp) so it is also reachable by a docker-in-docker daemon in CI
APP_EXTRACT="${E2E_WORKDIR:-${LITE_GATEWAY_DIR}/.e2e}"
rm -rf "$APP_EXTRACT" && mkdir -p "$APP_EXTRACT"

cleanup() {
  [ -n "${KEEP_CONTAINER:-}" ] || docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$APP_EXTRACT"
}
trap cleanup EXIT

if [ -z "${LITE_GATEWAY_IMAGE:-}" ]; then
  LITE_GATEWAY_IMAGE="lite_gateway:e2e"
  echo "Building $LITE_GATEWAY_IMAGE from $LITE_GATEWAY_DIR ..."
  docker build -q --build-arg NODE_VERSION="${NODE_VERSION:?set NODE_VERSION to NODE_IMAGE_VERSION from hive/common-ci-configuration, or LITE_GATEWAY_IMAGE to a built image}" \
    -t "$LITE_GATEWAY_IMAGE" "$LITE_GATEWAY_DIR" >/dev/null
fi

echo "Extracting /app from $LITE_GATEWAY_IMAGE ..."
cid=$(docker create "$LITE_GATEWAY_IMAGE")
docker cp "$cid:/app" "$APP_EXTRACT/app"
docker rm "$cid" >/dev/null
chmod -R a+rX "$APP_EXTRACT"

echo "Starting testnet HAF container ($HAF_TESTNET_IMAGE) as $CONTAINER ..."
docker run -d --name "$CONTAINER" \
  -e LITE_ACCOUNT_APP_ID \
  -e LITE_POSTS_APP_ID \
  -v "${HAF_SRC_DIR}:/haf_src:rw" \
  -v "${L2_FRAMEWORK_DIR}:/l2_framework:ro" \
  -v "${LITE_ACCOUNT_DIR}:/lite_account:ro" \
  -v "${LITE_POSTS_DIR}:/lite_posts:ro" \
  -v "${REPUTATION_TRACKER_DIR}:/reputation_tracker:ro" \
  -v "${LITE_GATEWAY_DIR}:/lite_gateway:ro" \
  -v "${APP_EXTRACT}/app:/lite_gateway_app:ro" \
  "$HAF_TESTNET_IMAGE" --skip-hived >/dev/null

echo "Waiting for PostgreSQL ..."
for _ in $(seq 1 30); do
  if docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then break; fi
  sleep 2
done

echo "Preparing the container (git, nodejs, pg_hba trust for local TCP) ..."
docker exec -u 0 "$CONTAINER" bash -lc '
  set -e
  if ! command -v git >/dev/null 2>&1 || ! command -v node >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq git nodejs >/dev/null
  fi
  node --version
  HBA=$(su postgres -c "psql -tAc \"SHOW hba_file\"")
  grep -q "127.0.0.1/32 trust" "$HBA" || { echo "host all all 127.0.0.1/32 trust" >> "$HBA"; echo "host all all ::1/128 trust" >> "$HBA"; }
  su postgres -c "psql -tAc \"SELECT pg_reload_conf()\"" >/dev/null
'

echo "Installing the test-tools (poetry) environment ..."
docker exec "$CONTAINER" bash -lc '
  set -e
  export PATH="$HOME/.local/bin:$PATH"
  # PEP 668: Debian-managed Python in the HAF image; throwaway container. The image points
  # pip at an internal cache whose name has resolved flakily (IPv6-only record), so retry
  # and finally fall back to the public index. pipx is pinned: 1.19.3+ needs a newer packaging
  # than the Debian one, and 1.20+ rejects the group-writable ~/.local/share.
  pip_install() { python3.14 -m pip install -q --break-system-packages pipx==1.19.2; }
  pip_install || { sleep 5; pip_install; } || { sleep 10; pip_install; } || {
    echo "pip via ${PIP_INDEX_URL:-default index} failed; falling back to public PyPI"
    unset PIP_INDEX_URL PIP_TRUSTED_HOST
    pip_install
  }
  python3.14 -m pipx install poetry==2.1.3 >/dev/null
  cd /haf_src/tests/integration/haf-local-tools && poetry install
'

echo "Staging the test ..."
docker exec "$CONTAINER" bash -lc '
  cp /lite_gateway/tests/e2e/test_lite_gateway.py /haf_src/tests/integration/system/applications/
'

echo "Running pytest ..."
docker exec "$CONTAINER" bash -lc '
  export PATH="$HOME/.local/bin:$PATH"
  export HIVED_PATH=/home/hived/bin/hived GET_DEV_KEY_PATH=/home/hived/bin/get_dev_key CLI_WALLET_PATH=/home/hived/bin/cli_wallet
  export BLOCK_LOG_UTIL_PATH=/home/hived/bin/block_log_util COMPRESS_BLOCK_LOG_PATH=/home/hived/bin/compress_block_log
  export DB_URL=postgresql://haf_admin@127.0.0.1:5432/haf_block_log
  export L2_FRAMEWORK_DIR=/l2_framework
  export LITE_ACCOUNT_DIR=/lite_account
  export LITE_POSTS_DIR=/lite_posts
  export REPUTATION_TRACKER_DIR=/reputation_tracker
  export LITE_GATEWAY_APP_DIR=/lite_gateway_app
  APPS=/haf_src/tests/integration/system/applications
  cd /haf_src/tests/integration/haf-local-tools
  poetry run pytest -p no:cacheprovider -o addopts= -s \
    --junitxml=/tmp/lite_gateway_e2e_report.xml \
    "$APPS/test_lite_gateway.py"
'

docker cp "$CONTAINER:/tmp/lite_gateway_e2e_report.xml" "${LITE_GATEWAY_DIR}/lite_gateway_e2e_report.xml" 2>/dev/null || true
echo "E2E test passed."
