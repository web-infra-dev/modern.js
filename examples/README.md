# Modern.js Examples

Example projects for [Modern.js](https://modernjs.dev).

Every workspace project under `examples/`, including nested Module Federation projects, uses exactly `latest` for its `@modern-js/*` installation dependencies. This means the registry's published stable release, not the current checkout or an unpublished framework feature. You can copy an example directory out of this repo and use it directly with `pnpm install && pnpm dev`.

`pnpm check-dependencies` enforces this contract in `dependencies`, `devDependencies` and `optionalDependencies`, without restricting third-party versions. Example package names must match `@examples/*` and be excluded by `.changeset/config.json`, so ordinary and canary release bumps leave their manifests unchanged.

To run one inside this repo (examples are also members of the pnpm workspace, resolved against the published packages, pinned by the root lockfile):

```bash
pnpm install   # at the repo root
cd examples/<example>
pnpm dev
```

> Note: `latest` follows the npm dist-tag. When the next major version of Modern.js is published, these examples must be updated together with it.

## Examples

| Example                                                        | Description                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [basic-withZephyr](./basic-withZephyr)                         | Basic app deployed with [Zephyr Cloud](https://zephyr-cloud.io) via `zephyr-modernjs-plugin` |
| [deploy/self-built-node](./deploy/self-built-node)             | Deploying the build output on a self-hosted Node.js (Express) server                         |
| [mcp-apps-openui](./mcp-apps-openui)                           | Compose interactive build and performance reports with OpenUI and MCP Apps                   |
| [modern-js-deploy-csr](./modern-js-deploy-csr)                 | CSR app deployment (Vercel / Netlify configs included)                                       |
| [modern-js-deploy-ssr](./modern-js-deploy-ssr)                 | SSR app deployment (Vercel / Netlify configs included)                                       |
| [og-image](./og-image)                                         | Build-time or on-demand PNG share images with Satori, Resvg and SSR metadata                 |
| [module-federation/base](./module-federation/base)             | Module Federation basics: host consumes a remote component                                   |
| [module-federation/app-export](./module-federation/app-export) | Module Federation app-level export: remote exports a full app via bridge                     |
| [react-compiler](./react-compiler)                             | Enabling React Compiler with `@rsbuild/plugin-babel`                                         |
| [sse](./sse)                                                   | Server-Sent Events with BFF (Hono) and custom server middlewares                             |
| [test-playwright](./test-playwright)                           | E2E testing with Playwright                                                                  |
| [test-vitest](./test-vitest)                                   | Unit testing with Vitest                                                                     |

The [Modern.js Storybook example](https://github.com/rstackjs/storybook-rsbuild/tree/main/sandboxes/modernjs-react) is maintained in the Storybook Rsbuild repository.
