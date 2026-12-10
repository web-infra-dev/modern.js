# Module Federation Integration & E2E Fixtures

End-to-end and integration tests for Modern.js built-in Module Federation (`@modern-js/plugin-module-federation` and `@modern-js/runtime/mf`).

## Fixture Topology

Each Lab suite copies only the required fixture apps into an isolated temporary workspace (`scripts/workspace.mjs`) and allocates ephemeral ports (`scripts/lab.mjs`):

- `host/` — Modern.js streaming SSR / CSR consumer host (`lab_host`).
- `provider/` — Modern.js remote producer (`lab_provider`) exposing ordinary React components, data loaders, route-scoped Bridge applications, and Service Apps.
- `nested/` — Intermediate Modern.js remote (`lab_nested`) for transitive federation tests.
- `library/` — Rslib remote (`lab_library`) for cross-tool component, asset, and HMR/update tests.
- `fixtures/` — Focused route overlays for Bridge input contracts (`bridge-contracts`), i18n/prefetch mount isolation (`application-isolation`), and SSR/CSR Service hosts (`service-app`).
- `unit/` — Unit tests for route-scope selection and root expose transformation.

## Shards & Scheduling

[`scripts/groups.mjs`](./scripts/groups.mjs) assigns every `tests/*.test.ts` file to one of three groups:

- `A` / `B` — Lab browser & server E2E shards, executed in both `dev` (`lab-dev-A`, `lab-dev-B`) and `production` (`lab-production-A`, `lab-production-B`) modes.
- `common` — Mode-independent CLI build, TypeScript inference, static Rspack invalidation, and SSR hot-update coordination suites (plus `unit/*`).

[`scripts/results.mjs`](./scripts/results.mjs) verifies CI shard artifacts dynamically against `scripts/groups.mjs` (every registered file executed, `0` failed, `0` skipped, `0` retried, and `0` leaked processes or temp workspaces).

## Running Locally

Build required workspace packages first (`@modern-js/app-tools`, `@modern-js/runtime`, `@modern-js/plugin-i18n`), then run a single test file or shard:

```bash
# Single suite (restrict Lab suites to one mode with MF_LAB_MODE=dev or production)
MF_LAB_MODE=production pnpm --filter mf-lab-tests exec rstest run tests/rendering.test.ts

# Scheduling & process-supervisor contract tests
node tests/integration/module-federation/scripts/parallelism.test.mjs
node tests/integration/module-federation/scripts/process-tracker.test.mjs

# Full CI shard with process/workspace leak audit
node tests/integration/module-federation/scripts/run.mjs common /tmp/mf-artifacts/common
```
