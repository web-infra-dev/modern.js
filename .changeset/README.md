# Changesets

仅给本次直接影响的可发布包选择 `patch` 或 `minor`，不列私包、`@examples/*` 或 `@modern-js/main-doc`。跨领域改动不必强加 scope。`pnpm check-changeset` 会校验文件名、包名和双语摘要格式。

```markdown
---
'@modern-js/<pkg>': patch
---

fix(scope): describe the user-visible change

fix(scope): 说明用户可见的改动
```
