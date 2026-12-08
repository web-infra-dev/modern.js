---
'@modern-js/plugin-module-federation': minor
'@modern-js/runtime': patch
---

feat(mf): deduplicate Node/Edge Service runtime logic, enable `manifest.collectBridgeMetadata` by default for producers, and support opt-in pure-CSR `direct` mode with `serviceProvider.cors`

- Deduplicate Producer `client` snapshot wrapping and same-origin Service ingress validation/forwarding between Node (`service.ts`) and Edge Worker (`edgeService.ts`) runtimes.
- Enable `manifest.collectBridgeMetadata` by default (`true`) for Modern.js producers while honoring explicit `manifest: { collectBridgeMetadata: false }` overrides.
- Support opt-in `services[id].direct` for pure static serverless CSR hosts paired with `serviceProvider.cors` (`boolean | string | string[]`) across Node and Edge Worker Service producers, and document caching & CSR direct-mode trade-offs.
- Fix a race condition in `@modern-js/runtime` Document child compilation during concurrent SSR builds by only registering the Document child compiler on web targets and writing temporary Document entry files atomically.
