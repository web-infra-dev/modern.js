# 自定义 i18n 包装实例在 CSR 中检测查询语言并按路径前缀更新地址

- 适用形态：CSR 开发服务，csr 入口关闭 SSR，`localePathRedirect: true` 且开启 detector，`ignoreRedirectRoutes` 包含 `/detect`

## 必须做到的

访问 `/csr/detect?lng=zh-Hant-TW` 时，原始 HTML 不包含 SSR 渲染的译文，不发生重定向且地址保持不变。页面最终显示繁体中文，当前语言包含 `zh-Hant-TW`。

访问 `/csr?lng=zh-Hant-TW` 时，直接导入实例的 `t()` 最终显示繁体中文，当前语言包含 `zh-Hant-TW`，地址变为 `/csr/zh-Hant-TW?lng=zh-Hant-TW`。点击切换到英文后直接实例显示 `Hello World from SDK`，地址变为 `/csr/en?lng=zh-Hant-TW`；点击切换回繁体后直接实例恢复繁体中文，地址变为 `/csr/zh-Hant-TW?lng=zh-Hant-TW`。

## 绝不能出现的

- 该 CSR 入口由服务端直接渲染出译文。
- 忽略 `ignoreRedirectRoutes` 对 `/csr/detect` 的重定向豁免。
- 查询参数未被识别为当前语言。
- 在 `/csr` 非忽略路由切换语言后 URL 前缀未更新、触发刷新，或文案与 URL 语言不一致。
