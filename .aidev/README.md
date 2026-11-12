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

Every suite runs in an image of `runtime/Dockerfile` built on
`registry.gitlab.syncad.com/hive/common-ci-configuration/node-test-tools:develop`, the
image CI's node jobs use, as `docker run --network none --user <uid>:<gid>`: the base's
node and pnpm, the pnpm store of `pnpm-lock.yaml`, shellcheck and psql.
`.aidev/pnpm-deps.sh` installs `node_modules` offline from that store. Neither the
Dockerfile nor this profile pins a tool version: they are hive/common-ci-configuration's
(its `docker-bake.hcl`). `package.json#packageManager` has to name the pnpm the base
carries, since a run has no network to fetch another.

`project.yaml` follows that base (`environment.base`, `follow: true`): AIDEV resolves the
tag to a digest before every run and builds the Dockerfile on it, rebuilding when the tag,
the Dockerfile or an input (`environment.inputs`) moves, with no commit here. See
ai/aidev `docs/operations/project-test-runtimes.md`, *A followed base*.

### The seed pin

`environment.image` is the seed: what AIDEV reads before a slot is resolved (pull host
admission, the health row), not the image the suites run in. It never has to move once
the followed base is approved. To make one — or when the approved declaration does not
follow a base yet and an input moved — build it by hand, in the same commit:

1. Run `.aidev/runtime/build.sh --push` (needs push rights on the registry). It builds on
   `environment.base` and prints
   `registry.gitlab.syncad.com/hive/lite_gateway/aidev-tests@sha256:<digest>`, building
   and pushing only when the input-hash tag (`aidev-<hash>`) is not already there.
2. Put that reference in `project.yaml`'s `environment.image`.

`input_hash` in `runtime/build.sh` hashes the files `environment.inputs` names; a change
to one list is a change to the other.

`environment` (its `inputs` and `packages` included) is a protected class: AIDEV
applies the *approved* base's declaration, so a change to it lands on
`aidev/integration` first, with `--approve-sandbox-change`.

## Not covered by AIDEV

- `test_e2e` / `test_e2e_test_namespace` (HAF testnet + l2_framework + lite_account +
  reputation_tracker + lite_posts + the gateway image) — CI only, on the handoff MR.
- Image build and npm publish of `@hiveio/lite-account` — CI keeps doing both; the
  profile has no `publish:` section.
