# Modern.js Module Federation

The built-in adapter is applied by app-tools when module-federation.config.ts exists. Users install @module-federation/enhanced and configure MF without registering this package manually. Set moduleFederation to false to retain the legacy plugin. Simultaneous activation fails before legacy configuration evaluation.

The adapter preserves the modern-js-v3 2.9.2 component integration and uses matching MF engine, Bridge, Node adapter and related packages. Runtime APIs and types use @module-federation/enhanced/runtime, without extra runtime or runtime-core application dependencies. Bridge application SSR additionally requires the engine's renderer callbacks and shared stream support. Service App deployment uses the same application providers and consumers with private service bindings. Edge (`webworker` / `web-worker`) targets automatically enter Edge Service mode: preserving native Worker output without `async-node` / `commonjs-module` / `nodeRuntimePlugin` / `ssrRemoteEntry.js`, statically assembling `dist/worker/mf-service-provider.js` for `isService: true` producers, and supporting custom `fetch` / `resolveFetch` (such as Cloudflare Service Bindings). Additional shared tree-shaking work remains separate.

The adapter defaults the top-level shareStrategy to loaded-first for browser and server builds. Explicit strategy configuration is preserved for ordinary remotes. Service App bindings reject version-first with a configuration diagnostic because it discovers containers before expose selection. The MF runtime supplies the loaded-first default to shared entries without an extra strategy runtime plugin.

## Package boundaries

app-tools imports only the activation entry and configuration types. The activation entry checks config presence, explicit disabling, legacy registration and the application's engine dependency before dynamically importing the implementation. Configuration paths are relative to appDirectory.

This package consumes lower-level builder, server and plugin APIs. Its structural CLI interface avoids a runtime, type or build dependency on app-tools or the Modern runtime package. Browser and SSR hooks are internal implementation files. Injected server/runtime entries resolve from this package so applications do not need to declare this adapter as a direct dependency.

## Capability and test mapping

| Existing capability                                                                                          | Implementation                                                    | Coverage                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Config loading, independent CSR/SSR patches, async entries, optimization defaults, producer lazy compilation | src/cli/configPlugin.ts                                           | configPlugin.test.ts, lab activation.test.ts                                               |
| Automatic activation, disabling, inline/custom config and legacy conflict detection                          | src/cli/activation.ts, src/cli/index.ts                           | activation.test.ts, lab activation.test.ts                                                 |
| Browser/server federation, manifests and static asset public paths                                           | src/cli/plugin.ts, src/cli/ssrPlugin.ts                           | ssrPlugin.test.ts, lab rendering.test.ts                                                   |
| Runtime sharing and Node support                                                                             | src/cli/configPlugin.ts                                           | configPlugin.test.ts, lab rendering and fault suites                                       |
| SSR data execution and client-to-server loader calls                                                         | src/ssr-runtime/injectDataFetchFunctionPlugin.tsx, src/cli/server | lab data-fetch.test.ts and error-recovery.test.ts                                          |
| Development remote revalidation and flushing                                                                 | src/ssr-runtime/devPlugin.tsx                                     | lab rendering.test.ts                                                                      |
| Production server chunks, CORS and bounded file caching                                                      | src/server                                                        | staticMiddleware.test.ts, fileCache.test.ts, fileCache.real.test.ts, lab rendering.test.ts |
| Remote replacement, nested loading and runtime plugins                                                       | MF engine and Bridge integration                                  | lab advanced.test.ts and inspect.test.ts                                                   |
| Data prefetch and loader lifecycle                                                                           | MF Bridge integration                                             | lab data-fetch.test.ts and comparison.test.ts                                              |
| DTS and custom output roots                                                                                  | MF engine and config adapter                                      | lab activation.test.ts                                                                     |
| Existing shared tree-shaking switch                                                                          | src/cli/plugin.ts, src/cli/ssrPlugin.ts                           | adapter branch compatibility tests                                                         |

The lab runs development and production build plus serve against independent temporary workspaces. It checks original SSR responses, hydration and real interaction, actual failed HTTP responses, runtime hooks, fallbacks, isolation and restoration. Prefetch benefit uses final real-data paint timestamps from the same navigation origin, with identical controlled component-download delays.

Legacy compatibility remains covered both by the CLI tests and the i18n MF fixtures, which explicitly disable built-in MF.

Direct Bridge imports do not enable the MF engine's automatic router alias by default because Modern owns router integration. An explicit bridge.enableBridgeRouter setting is preserved.

## Verification

From the workspace root:

```sh
pnpm --filter @modern-js/plugin-module-federation build
pnpm --filter @modern-js/plugin-module-federation test
pnpm --filter @modern-js/app-tools build
pnpm --filter @modern-js/app-tools test
pnpm --filter mf-lab-tests test
MF_LAB_MODE=dev pnpm --filter mf-lab-tests test tests/data-fetch.test.ts -t prefetch
```

Select an existing Chrome installation with PUPPETEER_EXECUTABLE_PATH if required. Build outputs, dependencies and writable caches belong to the task worktree. Keep errors strict outside explicitly asserted fault scenarios.

Applications use `createReactRemote` from `@modern-js/runtime/mf`,
`createModernBridgeComponent` from `@modern-js/runtime/mf/provider`, and
`useDiscovery` from `@modern-js/runtime/mf/discovery`. Modern supplies Bridge,
while applications install Enhanced. Direct Bridge imports (`ReactRemote`,
`createBridgeComponent`) from `@module-federation/react` and Service helpers
(`serviceApp`, `prefetchBridgeService`) from `@module-federation/react/service`
remain supported for existing integrations.

The package exports root CLI registration, config-plugin, ssr-plugin, data-fetch-server-plugin, Service HTTP middleware through service, configuration types and package metadata. Injected server and runtime files resolve within the adapter. Runtime aliases use the app context metaName.
The framework MF entry also provides Modern application renderer callbacks and a provider helper.
General runtime APIs continue to come from @module-federation/enhanced/runtime.
The producer registers its framework import with the engine's manifest analyzer.
Service deployment is documented in the [Service App guide](../../document/docs/en/guides/advanced-features/module-federation/service-app.mdx). Coordinated server remote replacement is described below.

## Modern application SSR

Export a Modern Root through the provider helper to use framework rendering,
loader snapshots and independent hydration with the shared Bridge implementation:

```tsx
import '@modern-js/runtime/registry';
import { createRoot } from '@modern-js/runtime/react';
import { createModernBridgeComponent } from '@modern-js/runtime/mf/provider';

const Root = createRoot({ route: '/product' });
export default createModernBridgeComponent({ rootComponent: Root });
```

The existing `createBridgeComponent` remains available. An explicit equivalent
passes `render`, `hydrate` and `renderStream` from `@modern-js/runtime/mf/provider` to it.
Generic CSR providers do not need these callbacks. The Node build selects the
server callbacks while the browser uses the existing Browser Router, or the
configured Hash Router. Only an explicit `memoryRoute` selects independent memory
navigation.

`route` selects exported content. Mounting this Root at `/inventory` exposes its
detail page at `/inventory/detail/42`. The initial server request, restored loader
data and browser Router use that same mount. The original `/product` path is only
relevant to the producer's standalone application and its separate data endpoints.
Props updates retain the hydrated Root and Router. A changed mount basename
creates a new instance and cleans up the previous one.

The Host adapter supplies request and document lifecycle information to Core's
shared stream engine. It does not implement another consumer or change Router
package aliases. Browser and Node exports use the same application definition,
and browser entrypoints do not import the Node stream engine. Hash navigation
retains its CSR behavior because the initial HTTP request does not carry the URL
fragment.

The initial Modern Bridge SSR validation baseline is React and React DOM 19.3.1,
with matching producer server and browser versions. Unpatched React 18.3.1 has a
Node streaming UTF-8 boundary bug that can emit NUL bytes and corrupt HTML in
development and production. See [React #26228](https://github.com/facebook/react/pull/26228)
and [React #31134](https://github.com/facebook/react/issues/31134). It is outside
the initial SSR support boundary. The adapter does not patch React, strip bytes,
or add a runtime version guard. Existing CSR support remains unchanged.

## SSR cache updates

When Node SSR is enabled (and `manifest` is not disabled), Modern automatically
enables server ownership tracking, per-request consumed SSR snapshot hydration,
and the service-lifetime update manager (pure CSR hosts consuming Service Apps
with server-side `runtimePlugins` can also opt in via `moduleFederation: { ssr: true }`).
Modern binds the manager to its application resources, including Service ingress and
producer caches. Application code does not need to connect the low-level
`createSSRUpdateAdapter` manually.

Server code imports the public APIs from `@modern-js/runtime/mf/update`:

<!-- prettier-ignore -->
```ts
import { shouldUpdateRemote, updateRemotes } from '@modern-js/runtime/mf/update'

const remote = {
  name: 'shop',
  entry: 'https://cdn.example.com/shop/mf-manifest.json',
}

// Run outside an active SSR request in a running Modern server.
if (await shouldUpdateRemote(remote, { revalidate: true })) {
  const result = await updateRemotes([remote], { revalidate: true })
  console.log(result.changed, result.generation)
}
```

`shouldUpdateRemote` returns `Promise<boolean>` and checks candidate deployment
data without changing the active runtime. The registered manifest URL can stay
the same. Pass raw `mf-manifest.json` documents via `manifest` and resolved
provider snapshots via `moduleInfo` (never mixed). Both `shouldUpdateRemote` and
`updateRemotes` also accept a complete `GlobalModuleInfo` map directly, diffing
it against the active runtime so loaded changed providers trigger a
whole-application generational rebuild (`mode: 'application'`) while unloaded
changed providers only refresh their snapshot in place (`mode: 'snapshot'`).
`updateRemotes` checks again when the operation executes and returns a
`Promise<RemoteUpdateResult>`, including `operationId`, `changed`, `mode` and
`generation`. Both APIs accept `signal`, `revalidate` and
`application`. Use `application` to select the MF application name when several
services share a process and there is no owning request context. The name must
select one service in that case. Give independent applications distinct names. These APIs
require a running Modern server with the capability enabled and do not perform
browser-side remote replacement.

The lightweight `mf/update` entry supports native Node ESM and CommonJS imports
without loading the React rendering integrations. It still requires the running
Modern server described above. A release controller can trigger updates through
an application-controlled endpoint, which must use the after-response form when
its request is owned by the update coordinator. The complete `mf` entry retains
the same API exports for compiled application code.

Once an update selects candidate module information, Host runtimes and the
application's Service ingress use that captured snapshot through rebuilding.
User `afterResolve` plugins must preserve its deployment identity. Changes to
request headers and other request policy remain supported. Capturing metadata
does not retain overwritten artifact bytes, so production releases still need
immutable versioned resources.

Provider lookup reuses the MF build identifier derived from its provider name
and manifest `buildVersion`. Concurrent versions of one provider need distinct
build versions, such as a per-release `MF_BUILD_VERSION` supplied during build.
Do not rewrite that manifest field independently of the compiled runtime.

In development, Modern assigns one `buildVersion` before each application build.
The browser and Node compilations use that same value in their container identities
and manifests. Invalidating one target also rebuilds the other target, and Modern
publishes the merged manifest only after both outputs complete with the current
version. Production keeps the configured release version and updates when the
application calls the update API.

When a selected provider is already used by another application, a new Host
adopts that provider's loaded singleton records of the same package version
before evaluating its renderer. This keeps retained components and the Host on
the same runtime dependencies. Non-singleton dependencies and other package
versions retain their normal MF selection. Conflicting loaded singletons among
the selected providers fail initialization.

An explicit remote `client` entry is embedded in HTML published after that update.
Subsequent updates to that remote must also supply its matching client entry.
Already-issued HTML is unchanged. Keeping those documents usable requires an
initial release mapping and retained immutable browser assets.

Inside an owning SSR request or loader, submit a deferred update instead:

<!-- prettier-ignore -->
```ts
const receipt = updateRemotes([remote], { defer: 'after-response' })
console.log(receipt.operationId, receipt.phase)
```

This overload returns a synchronous `RemoteUpdateReceipt`, not a completion
Promise. It schedules execution after the request's response and registered
producer work settle. A plain update from that active request is rejected because
waiting for its own drain would deadlock. The receipt identifies accepted work,
not successful publication. Its `revision` is diagnostic metadata, not a release
ordering input.

Production updates run when the server calls the update API. A Server plugin
can schedule a check in `onPrepare` and cancel its timer on close. This works
without any incoming SSR requests. For a complete example, see the
[SSR update guide](../../document/docs/zh/guides/advanced-features/module-federation/ssr-update.mdx).

In development, browser HMR and incoming SSR requests prompt the owning server
to check its known manifest URLs. Server publication prepares the next request.
The browser continues to use the bundler's HMR and reload fallback. A remote
Service App renders in its own server process and sends the client snapshot
associated with the response. Its Host forwards the stream.

During updates, new SSR requests wait by default. Set
`ssr.application.requestPolicy` to `'csr'` for an HTML shell or use a synchronous
function of `{ entryName }` to choose between `'wait'` and `'csr'` per entry.
The resource owner drains response streams and registered producer work before
invalidation and rebuilds the application as a new generation
(`mode: 'application'`), while `GlobalModuleInfo` updates affecting only
unloaded remotes apply in-place snapshot updates (`mode: 'snapshot'`) without
draining.
A destructive failure can leave SSR unavailable until a later successful update.
Neither cancellation nor an update failure guarantees restoration of already
invalidated application state. Production deployments that retain old HTML also
need matching immutable browser assets and release metadata.

The low-level `createSSRUpdateAdapter` requires explicit runtime ownership.
Execute compiled entry loading and reloading through `adapter.run`, including
`run: adapter.run` in the resource application options. Bind consumers created
through runtime APIs with `adapter.bindRuntime(instance)`. Instances are never
adopted merely because their names match in the global federation registry.
The automatically installed server plugin supplies this ownership for normal apps.

See the [SSR update guide](../../document/docs/zh/guides/advanced-features/module-federation/ssr-update.mdx),
[server coordination contract](../../server/core/SSR_REQUEST_COORDINATION.md)
and [Weather Lab integration tests](../../../tests/integration/module-federation/README.md#producer-updates-and-ssr-cache-validation)
for examples, validation and limits. The work owner is server-local, including on
Service producers, and is never serialized into Service requests or responses.

### Local Core preview integration

For development against an unpublished Core change, build `@module-federation/react`, `@module-federation/sdk`, and `@module-federation/node` in the Core checkout. Install Modern with its frozen lockfile in an independent worktree. Overlay each matching package's Core `package.json` and built `dist` in that worktree's `node_modules/.pnpm` virtual store, retaining the surrounding pnpm dependency links (including all Bridge peer variants). Move the installed package directory aside before copying so pnpm's hardlinked store files are never modified in place. This verifies actual package exports and declarations without committing machine-local paths or changing package versions. Remove the overlay by restoring the original directories or using a fresh install. When a synchronized preview is available, update the `@module-federation/*` preview pins together and regenerate the lockfile instead.

Use a `TMPDIR` outside any application with `"type": "module"` when running fixtures that generate `.js` CommonJS containers.
