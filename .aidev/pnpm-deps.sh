# shellcheck shell=bash
# Sourced, not executed, from the repository root by .aidev/run-checks.sh: installs
# node_modules, which a fresh checkout lacks before anything in it can be linted,
# type-checked or tested. Returns non-zero when the install fails.
#
# The suites run in the image of .aidev/runtime/Dockerfile under `--network none`, so
# the install is offline, from the pnpm store baked into that image. It is skipped
# when the marker names this pnpm-lock.yaml and this image (the store's build time
# and node's version identify it: the digest is not visible inside the container).

runtime_id="store-$(stat -c %Y "${npm_config_store_dir:-/nonexistent}" 2>/dev/null) node-$(node --version)"
marker_want="$(sha256sum pnpm-lock.yaml | cut -d' ' -f1) $runtime_id"
marker=node_modules/.aidev-pnpm-lock-sha256

if [ "$(cat "$marker" 2>/dev/null)" != "$marker_want" ]; then
    echo "node_modules is not the install of pnpm-lock.yaml in this image: running pnpm install --offline" >&2
    pnpm install --offline --frozen-lockfile < /dev/null || return 1
    printf '%s\n' "$marker_want" > "$marker"
fi
