---
'@modern-js/runtime': patch
'@modern-js/plugin-module-federation': patch
---

feat(mf): default discovery store to adopt latest snapshot on `sid` drift, merge updated remote entries in-place, fence out-of-order `sid` responses, and default `onSnapshotExpired` to `'defer'`

- Add `strictSid?: boolean` (default `false`) to `DiscoveryStoreOptions`, `DiscoveryRuntimePluginConfig`, and `moduleFederation.discovery` CLI config forwarding. When `false`, `completion`, `route`, `discover`, and nested child discovery accept drifted `sid` responses, merge the latest routes and `moduleInfo` (preserving sibling consumer `remotesInfo`), force-update changed application remote entries via `registerRemotes(..., { force: true })`, and advance `mount.sid` without throwing `SnapshotExpiredError` or `MODULE_CONFLICT`.
- Fence out-of-order concurrent responses using monotonic per-mount `sidEpoch` tracking (retrying once with the latest `mount.sid` and preserving newer resolved routes if a stale response arrives late) while still accepting sequential server rollbacks.
- Change the default fallback in `handleSnapshotExpired` when `resolver.onSnapshotExpired` is omitted from `'reload'` to `'defer'` to prevent reload loops under Service Worker-cached HTML shells.

feat(mf): 默认允许 discovery store 在 `sid` 漂移时合入最新快照、原地更新变更子应用入口、隔离并发乱序旧响应，并将 `onSnapshotExpired` 默认兜底改为 `'defer'`

- 在 `DiscoveryStoreOptions`、`DiscoveryRuntimePluginConfig` 及 `moduleFederation.discovery` CLI 配置转发中新增 `strictSid?: boolean`（默认 `false`）。默认模式下遇到 `sid` 变更直接合入最新路由与 `moduleInfo`（合并保留消费者 `remotesInfo`），通过 `registerRemotes(..., { force: true })` 原地更新变更的子应用入口并推进 `mount.sid`，不再抛 `SnapshotExpiredError` 或 `MODULE_CONFLICT`。
- 通过单调 `sidEpoch` 拦截并发乱序到达的旧快照响应（自动携带最新 `mount.sid` 重试一次并保护已解析的新路由不被倒退覆盖），同时兼容顺序请求的服务端回滚。
- 当未配置 `resolver.onSnapshotExpired` 时，将 `handleSnapshotExpired` 的默认返回值从 `'reload'` 调整为 `'defer'`，避免在 Service Worker 缓存旧 HTML 壳场景下触发刷页死循环。
