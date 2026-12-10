---
'@modern-js/runtime': minor
'@modern-js/plugin-module-federation': minor
'@modern-js/plugin-data-loader': patch
---

feat(mf): add progressive 3-stage micro-frontend application discovery and dynamic routing

- Support native micro-frontend dynamic discovery via `moduleFederation.discovery`, multi-layer dynamic routing, `mountId` Bridge isolation, `useDiscovery` / loader discovery APIs, and dynamic Service App ingress.
- Implement default `'matched-then-idle'` 3-stage progressive discovery (alongside `'on-demand'` and `'eager'` strategies) with lightweight route skeletons, slim matched-only initial SSR snapshots, idle background completion, and high-priority navigation fast-lane racing with snapshot `sid` expiration safety.

feat(mf): 新增微前端三阶段渐进式应用发现与动态路由编排

- 支持通过 `moduleFederation.discovery` 实现原生微前端动态应用发现、多层动态路由编排、`mountId` 跨 Bridge 隔离、`useDiscovery` 与 Loader 发现 API 以及动态 Service App 接入。
- 实现默认 `'matched-then-idle'` 三阶段渐进式发现（同时支持 `'on-demand'` 与 `'eager'` 策略），结合轻量路由骨架、首屏仅下发匹配路由快照、空闲补全与导航高优快车道竞速及 `sid` 过期保护。
