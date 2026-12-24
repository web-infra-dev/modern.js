# CSR 多入口应用按请求语言重定向无前缀路径

- 适用形态：CSR 开发服务，多入口应用中一个入口开启语言路径前缀，另一个入口关闭

## 必须做到的

开启 `localePathRedirect` 的入口访问 `/lang`、`/lang/`、`/lang/about`、`/lang/about/` 时，分别重定向到 `/lang/en`、`/lang/en`、`/lang/en/about`、`/lang/en/about`。

Cookie `i18next=zh` 时访问 `/lang` 重定向到 `/lang/zh`，`Accept-Language: zh-CN,zh;q=0.9` 时也重定向到 `/lang/zh`。Cookie 与请求头同时存在且冲突时，Cookie 优先于请求头。Cookie 为 en 且请求头为 zh 时重定向到 `/lang/en`。没有语言信息时回退到 `en`。

关闭 `localePathRedirect` 的入口访问 `/` 与 `/about` 时保持 200 响应且不产生重定向。

## 绝不能出现的

- 关闭重定向的入口被加上语言前缀或产生 3xx 响应。
- 忽略 Cookie、请求头或二者优先级，未选择请求中指定的语言。
- 尾斜杠未规范化、出现重复语言前缀，或停留在无前缀路径。
- 无语言信息时未回退到配置的 `fallbackLanguage`。
