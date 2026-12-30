# CSR 应用按当前语言设置 html lang 属性

- 适用形态：CSR 开发服务，开启 `htmlLangAttr` 与语言路径前缀

## 必须做到的

开启 `htmlLangAttr` 后，直接访问 `/lang/en` 时 `<html lang>` 为 `en`，直接访问 `/lang/zh` 时 `<html lang>` 为 `zh`。

在页面内切换到另一语言后，地址前缀、页面文案与 `<html lang>` 同步更新，且保持同一文档。

## 绝不能出现的

- `<html lang>` 缺失、停留在旧语言，或与当前页面文案语言不一致。
- 只有整页重新加载后才更新 `<html lang>`。
- 直接访问带前缀路径时 `<html lang>` 与路径语言不一致。
