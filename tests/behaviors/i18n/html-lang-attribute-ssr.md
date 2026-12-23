# SSR 应用在服务端响应和语言切换时设置 html lang 属性

- 适用形态：SSR 字符串模式开发服务，开启 `htmlLangAttr` 与语言路径前缀

## 必须做到的

服务端渲染 `/en` 的原始 HTML 包含 `<html lang="en">`，`/zh` 的原始 HTML 包含 `<html lang="zh">`。浏览器中 `document.documentElement.lang` 与当前路径语言及页面文案一致。

在页面内点击切换到另一语言后，地址前缀、页面文案与 `<html lang>` 同步更新，且保持同一文档。

## 绝不能出现的

- 原始 SSR HTML 缺少 `lang` 属性或值错误。
- 只有客户端脚本补写 `lang`，服务端响应本身不含正确属性。
- 切换语言后 `lang` 或页面文案停留在旧语言。
- 切换语言触发整页刷新。
