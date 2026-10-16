# Test runtime AIDEV runs lite_gateway's verification suites in (the profile's
# `environment: {kind: container}`, see ai/aidev docs/operations/project-test-runtimes.md).
#
# AIDEV runs it as `docker run --rm --network none --user <uid>:<gid> -v <workspace>:/work`,
# so everything a suite needs must already be in the image:
#   - Node 22 (CI's node:22-alpine major; glibc here so the pnpm store matches any host),
#   - pnpm, prepared through corepack so no download happens at run time,
#   - every package pnpm-lock.yaml resolves, fetched into a store that
#     `pnpm install --offline` links node_modules from (.aidev/pnpm-deps.sh),
#   - shellcheck (the static step) and psql (the db step).
#
# The image is built from pnpm-lock.yaml, so a lockfile change needs a rebuild and a
# new digest in .aidev/project.yaml in the same commit. Rebuild with .aidev/runtime/build.sh.
FROM koalaman/shellcheck:v0.11.0@sha256:61862eba1fcf09a484ebcc6feea46f1782532571a34ed51fedf90dd25f925a8d AS shellcheck

FROM node:22.23.3-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392

RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client \
    && rm -rf /var/lib/apt/lists/*
COPY --from=shellcheck /bin/shellcheck /usr/local/bin/shellcheck

# The suite runs as an arbitrary uid with no passwd entry, so HOME must be a
# directory anyone can write. Corepack and the pnpm store live outside HOME.
ENV HOME=/tmp \
    COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_ENABLE_NETWORK=0 \
    npm_config_store_dir=/opt/pnpm-store

# package.json carries `packageManager`, which corepack prepares; pnpm-lock.yaml
# (with the workspace file and the @hiveio registry in .npmrc) is what pnpm fetches.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc /tmp/pnpm-fetch/
RUN cd /tmp/pnpm-fetch \
    && corepack enable \
    && COREPACK_ENABLE_NETWORK=1 corepack install -g "$(node -p "require('./package.json').packageManager")" \
    && pnpm fetch \
    && cd / && rm -rf /tmp/pnpm-fetch \
    && chmod -R a+rwX /opt/pnpm-store /opt/corepack
