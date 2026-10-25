# Test runtime AIDEV runs lite_gateway's verification suites in (the profile's
# `environment: {kind: container}`, see ai/aidev docs/operations/project-test-runtimes.md).
#
# AIDEV builds it on the base the profile follows (`environment.base`: hive/common-ci-
# configuration's node-test-tools at `develop`, the image CI's node jobs run in) and runs
# it as `docker run --rm --network none --user <uid>:<gid> -v <workspace>:/work`, so
# everything a suite needs must already be in the image:
#   - node and pnpm, at the versions node-test-tools carries (this file pins none),
#   - every package pnpm-lock.yaml resolves, fetched into a store that
#     `pnpm install --offline` links node_modules from (.aidev/pnpm-deps.sh),
#   - shellcheck (the static step) and psql (the db step), from the base's apt sources.
#
# A moved base tag, lockfile or this file makes AIDEV rebuild on the next run.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-client shellcheck \
    && rm -rf /var/lib/apt/lists/*

# The suite runs as an arbitrary uid with no passwd entry, so HOME must be a
# directory anyone can write. The pnpm store lives outside HOME.
ENV HOME=/tmp \
    npm_config_store_dir=/opt/pnpm-store

# pnpm-lock.yaml (with the workspace file and the @hiveio registry in .npmrc) is what
# pnpm fetches; package.json's `packageManager` must name the pnpm the base carries,
# since a run has no network to fetch another.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc /tmp/pnpm-fetch/
RUN cd /tmp/pnpm-fetch \
    && pnpm fetch \
    && cd / && rm -rf /tmp/pnpm-fetch \
    && chmod -R a+rwX /opt/pnpm-store
