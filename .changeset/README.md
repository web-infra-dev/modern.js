# Changesets

影响已发布 npm 包的改动需在此目录新建 `<kebab-case>.md` 并运行 `pnpm check-changeset`（仅列直接改动的可发布包，排除 `@examples/*`、`@modern-js/main-doc` 与私包；只用 `patch`/`minor`；正文严格 1 行英文 + 空行 + 1 行中文，前缀用 `feat`/`fix`/`perf`/`docs`/`chore`，范围明确时加 `(scope)`，跨多领域时直接省略）。

## 模板

```markdown
---
'@modern-js/<pkg-a>': patch
'@modern-js/<pkg-b>': minor
---

feat: <single-line English summary>

feat: <单行中文摘要>
```

## 示例

```markdown
---
'@modern-js/runtime': patch
---

fix(runtime): use React Router's production build in client and SSR bundles

fix(runtime): 在客户端和 SSR 的生产构建中使用 React Router 的生产版本
```
