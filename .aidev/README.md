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
| `db` | `db/install_app.sh` into the stack's PostgreSQL, then `service/test/db.integration.test.ts` against it (CI's `test_db`) → `db.xml` |

| Slot | Steps | Stack |
|---|---|---|
| quick | unit, static | no |
| baseline, coverage | unit | no |
| full, canary | unit, static, db | yes (`test-stack.compose.yml`: postgres:17-alpine) |

`static` and `system` are unbound: AIDEV runs neither for a project. `coverage` repeats
the unit suite until the project has coverage tooling (`@vitest/coverage-v8`).

## The runtime image

Every suite runs in the digest-pinned
`registry.gitlab.syncad.com/hive/lite_gateway/aidev-tests` image of
`runtime/Dockerfile`, as `docker run --network none --user <uid>:<gid>`: Node 22, pnpm
through corepack, the pnpm store of `pnpm-lock.yaml`, shellcheck and psql.
`.aidev/pnpm-deps.sh` installs `node_modules` offline from that store.

### Changing dependencies (lockfile + digest bump)

The image is built from `pnpm-lock.yaml` (and `pnpm-workspace.yaml`, `.npmrc`,
`packageManager`), so a change to any of them needs a new image in the same commit:

1. Run `.aidev/runtime/build.sh --push` (needs push rights on the registry). It prints
   `registry.gitlab.syncad.com/hive/lite_gateway/aidev-tests@sha256:<digest>`, building
   and pushing only when the input-hash tag (`aidev-<hash>`) is not already there.
2. Put that reference in `project.yaml`'s `environment.image`.

## Not covered by AIDEV

- `test_e2e` / `test_e2e_test_namespace` (HAF testnet + l2_framework + lite_account +
  lite_posts + the gateway image) — CI only, on the handoff MR.
- Image build and npm publish of `@hiveio/lite-account` — CI keeps doing both; the
  profile has no `publish:` section.
