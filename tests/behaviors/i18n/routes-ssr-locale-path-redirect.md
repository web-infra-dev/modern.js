# SSR 路由应用按请求语言重定向无前缀路径

- 适用形态：SSR 字符串模式开发服务，约定式 `[lang]` 路由，`localePathRedirect: true` 且开启 detector

## 必须做到的

访问 `/`、`/about`、`/about/` 时分别重定向到 `/en`、`/en/about`、`/en/about`。

Cookie `i18next=zh` 时访问 `/` 重定向到 `/zh`，`Accept-Language: zh-CN,zh;q=0.9` 时也重定向到 `/zh`。Cookie 与请求头同时存在且冲突时，Cookie 优先。Cookie 为 en 且请求头为 zh 时重定向到 `/en`。

## 绝不能出现的

- 无前缀路径不重定向或重定向到错误语言。
- 尾斜杠未规范化。
- Cookie、请求头或二者优先级被忽略。
