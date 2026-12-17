---
'@modern-js/runtime': patch
'@modern-js/plugin-module-federation': patch
---

feat(mf): default discovery store to adopt latest snapshot on `sid` drift and default `onSnapshotExpired` to `'defer'`

- Add `strictSid?: boolean` (default `false`) to `DiscoveryStoreOptions`, `DiscoveryRuntimePluginConfig`, and `moduleFederation.discovery` CLI config forwarding. When `false`, `completion`, `route`, `discover`, and nested child discovery accept drifted `sid` responses, merge the latest routes and `moduleInfo`, and advance `mount.sid` instead of throwing `SnapshotExpiredError`.
- Change the default fallback in `handleSnapshotExpired` when `resolver.onSnapshotExpired` is omitted from `'reload'` to `'defer'` to prevent reload loops under Service Worker-cached HTML shells. Retain reload behavior when `onSnapshotExpired` explicitly returns `'reload'`.

feat(mf): 默认允许 discovery store 在 `sid` 漂移时合入最新快照并将 `onSnapshotExpired` 默认兜底改为 `'defer'`

- 在 `DiscoveryStoreOptions`、`DiscoveryRuntimePluginConfig` 及 `moduleFederation.discovery` CLI 配置转发中新增 `strictSid?: boolean`（默认 `false`）。默认模式下 `completion`、`route`、`discover` 与嵌套子应用发现遇到 `sid` 变更时直接合入最新路由与 `moduleInfo` 并推进 `mount.sid`，不再抛 `SnapshotExpiredError`。
- 当未配置 `resolver.onSnapshotExpired` 时，将 `handleSnapshotExpired` 的默认返回值从 `'reload'` 调整为 `'defer'`，避免在 Service Worker 缓存旧 HTML 壳场景下触发刷页死循环；显式返回 `'reload'` 时仍保留原有行为。
