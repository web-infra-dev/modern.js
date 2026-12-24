# 配置的 locales 公共资源在开发和生产服务中可访问并用于 SSR 译文

- 适用形态：SSR 字符串应用开发服务与生产 build + serve，`server.publicDir` 为 `./locales`，默认公共目录为 `config/public`

## 必须做到的

开发服务可访问 `/text.txt` 返回 200 且内容为配置的公共文本；访问 `/locales/zh/translation.json` 与 `/locales/en/translation.json` 返回 200 且 JSON 内容与源文件一致，不产生重定向。开发服务渲染 `/zh` 与 `/en` 时使用该 locales 资源输出对应语言译文。

生产构建退出码为 0，产物包含 `dist/locales/zh/translation.json` 与 `dist/locales/en/translation.json` 且内容一致。生产服务对两个语言 JSON 返回 200 与一致内容，渲染 `/zh` 时输出中文译文。

## 绝不能出现的

- 静态资源或 locales 请求被语言重定向。
- locales 未复制进构建产物。
- 生产服务返回 404、错误语言或错误 JSON。
- 默认公共目录资源不可访问。
- SSR 页面无法从该 locales 资源读取译文。
