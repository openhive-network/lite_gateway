# lite_gateway under AIDEV

AIDEV verifies changes to this repository through the slots in `project.yaml`,
integrates them into `aidev/integration`, and hands that off to `master` through a
merge request: `aidev handoff lite-gateway --session <name>` opens or updates the merge
request and starts the GitLab pipeline on `aidev/integration`. Merge it **keeping the
source branch**: this project deletes source branches on merge by default, and
`aidev/integration` must survive (it is protected for that reason).

GitLab CI doesn't run for AIDEV branches (`ai/*`, `session/*`, pushes to
`aidev/integration`); see `.gitlab-ci.yml` `workflow:`. It still gates the merge into
`master`, including `test_e2e`, which AIDEV does not run.

## Branches

- `aidev/integration` — the integration branch. Automated work lands here and nowhere else.
- `ai/*` — one branch per task, created and deleted by the platform. Do not commit to them.
- `session/*` — a session's accumulated work, landed on the integration branch as a batch.

## Suites

`.aidev/run-checks.sh <suite> <step>...` runs the named steps and writes junit under
`test-results/<suite>/`; the exit code is the verdict.

| Step | What |
|---|---|
| `unit` | `vitest run` over `packages/*/lib` and `service/test` (CI's `unit_tests`); the database integration test skips here → `unit.xml` |
| `static` | `pnpm lint`, `pnpm format`, `pnpm typecheck` (CI's `lint`) and `shellcheck` on every `*.sh` (CI's `lint_bash_scripts`, but failing on findings) → `static.xml`, one case each |
| `coverage` | the `unit` file set under `vitest run --coverage` (v8 provider) → `coverage.xml`, and `cobertura-coverage.xml` over `packages/lite-account/lib` and `service/src` |
| `db` | `db/install_app.sh` into the stack's PostgreSQL, then `service/test/db.integration.test.ts` against it (CI's `test_db`) → `db.xml` |

| Slot | Steps | Stack |
|---|---|---|
| quick | unit, static | no |
| baseline | unit | no |
| coverage | coverage | no |
| full, canary | unit, static, db | yes (`test-stack.compose.yml`: postgres:17-alpine) |

`static` and `system` are unbound: AIDEV runs neither for a project. Coverage is
measured only here: `pnpm test` and CI's `unit_tests` do not run it.

## The runtime image

Every suite runs in the digest-pinned
`registry.gitlab.syncad.com/hive/lite_gateway/aidev-tests` image of
`runtime/Dockerfile`, as `docker run --network none --user <uid>:<gid>`: Node 22, pnpm
through corepack, the pnpm store of `pnpm-lock.yaml`, shellcheck and psql.
`.aidev/pnpm-deps.sh` installs `node_modules` offline from that store.

### Changing dependencies (lockfile + digest bump)

The image's inputs are `environment.inputs` in `project.yaml`: `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `.npmrc`, `package.json#packageManager` (that field only) and
`.aidev/runtime/Dockerfile`. They must name the same files `input_hash` in
`runtime/build.sh` hashes; a change to one list is a change to the other. AIDEV
refuses a commit that moves an input without a matching `environment.image`
(`*_runtime_lockstep`), and one that moves the image while no input moved.

When only `pnpm-lock.yaml` moved, AIDEV's quick and full gates try, in order (the
`packages:` declaration in `project.yaml`):

1. `current_image` — `pnpm install --offline --frozen-lockfile` in the pinned image,
   without network. If it succeeds (a workspace link, a package already in the
   store), the suites run in that image unchanged.
2. `package_cache` — `pnpm fetch` into a per-lockfile docker volume seeded from the
   image's `/opt/pnpm-store`, then the offline install again; the suites run in the
   pinned image with that store mounted read-only.
3. rebuild — when neither answered, or another input moved (`packageManager`,
   `pnpm-workspace.yaml`, `.npmrc`, the Dockerfile): the gate runs
   `.aidev/runtime/build.sh --push` itself and commits the new `environment.image`,
   provided `build.sh` is unchanged from `aidev/integration`'s.

Rebuild by hand, in the same commit as the input change, when the gate cannot: the
commit edits `runtime/build.sh` (AIDEV runs only the approved script), the lock moves
outside AIDEV, or the rebuild is switched off on the worker:

1. Run `.aidev/runtime/build.sh --push` (needs push rights on the registry). It prints
   `registry.gitlab.syncad.com/hive/lite_gateway/aidev-tests@sha256:<digest>`, building
   and pushing only when the input-hash tag (`aidev-<hash>`) is not already there.
2. Put that reference in `project.yaml`'s `environment.image`.

`environment` (its `inputs` and `packages` included) is a protected class: AIDEV
applies the *approved* base's declaration, so a change to it lands on
`aidev/integration` first, with `--approve-sandbox-change`.

## Not covered by AIDEV

- `test_e2e` / `test_e2e_test_namespace` (HAF testnet + l2_framework + lite_account +
  lite_posts + the gateway image) — CI only, on the handoff MR.
- Image build and npm publish of `@hiveio/lite-account` — CI keeps doing both; the
  profile has no `publish:` section.
