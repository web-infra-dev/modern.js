# 自定义 i18n 包装实例在 SSR 中从请求检测语言并保持到水合后

- 适用形态：SSR 字符串模式开发服务，自定义包装实例，`i18nextDetector: true`，index 入口 `localePathRedirect: false`，SDK backend

## 必须做到的

请求 `/?lng=zh-Hant-TW`、带 Cookie `i18next=zh-Hant-TW` 的 `/`、带 `Accept-Language: zh-Hant-TW,zh;q=0.9` 的 `/` 均返回 200 且不发生重定向。原始 HTML 包含繁体中文译文且不包含英文 SDK 译文。

浏览器访问 `/?lng=zh-Hant-TW` 时页面显示繁体中文，当前语言包含 `zh-Hant-TW`，地址保持为 `/?lng=zh-Hant-TW`。水合后点击切换到英文显示 `Hello World from SDK`，再点击切回繁体恢复繁体中文，地址保持不变。

浏览器仅带 `Accept-Language: zh-Hant-TW,zh;q=0.9` 访问 `/` 时，服务端与浏览器均显示繁体中文，当前语言包含 `zh-Hant-TW`，且可交互切换到英文并切回繁体，地址保持为 `/`。

## 绝不能出现的

- 查询参数、Cookie 或请求头任一来源在 SSR 中未生效而返回英文回退内容。
- 原始响应不含译文，只依赖客户端渲染。
- 服务端检测到的语言未传递到客户端，水合后语言回退。
- 水合后页面无法交互切换语言。
- 发生语言路径重定向。
