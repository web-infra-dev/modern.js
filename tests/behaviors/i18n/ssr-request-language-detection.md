# 关闭路径重定向的 SSR 应用从查询参数、Cookie 和请求头检测语言并保持到客户端

- 适用形态：SSR 字符串模式生产 build + serve，`localePathRedirect: false`、`i18nextDetector: true`，使用自定义 i18n 包装实例

## 必须做到的

以下请求均返回 200 且不发生重定向：

- `GET /?lng=zh-Hant-TW` 且请求头为英文时，原始 HTML 输出中文译文。
- `GET /` 带 Cookie `i18next=zh-CN` 且请求头为英文时，原始 HTML 输出中文译文。
- `GET /?lng=fr-FR` 带 Cookie `i18next=zh-CN` 且请求头为英文时，原始 HTML 仍输出中文译文，未支持的查询参数不阻断后续 Cookie 检测。
- `GET /?lng=en` 带 Cookie `i18next=zh-CN` 且请求头为中文时，原始 HTML 输出英文译文，查询参数优先于 Cookie 与请求头。
- `GET /` 带英文 `Accept-Language` 时，原始 HTML 输出英文译文。

浏览器带中文 `Accept-Language` 加载 `/` 后，页面显示中文译文，水合后仍保持中文译文。

## 绝不能出现的

- 无路径前缀的请求被重定向。
- 区域语言码（如 `zh-Hant-TW`、`zh-CN`）未匹配到支持的 `zh`。
- 未支持的查询参数阻断后续 Cookie 检测。
- SSR 返回英文回退内容，或仅在客户端替换为中文。
- 服务端检测到的语言未传递到客户端，导致水合后语言翻转。
