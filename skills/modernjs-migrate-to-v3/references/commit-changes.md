# 提交迁移步骤

在用户授权的 Git 工作区，先核对 `git -C "$projectDir" status --short`。如有与本步无关的暂存改动，停止，不要一并提交。不要自行 `git add .` 或 `git add -A`。

```bash
bash scripts/commit-step.sh "$projectDir" "chore: migrate modern.js to v3 - <步骤名称>"
```

只有安装后确需包含锁文件时才加 `--include-lockfiles`：该选项会收集仓库内的锁文件，不限于应用目录。无变更时跳过。提交后用 `git diff --cached --stat` 和 `git status --short` 核对暂存区与工作区。
