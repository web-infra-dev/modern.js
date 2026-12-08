---
name: modernjs-migrate-to-v3
description: 将一个 Modern.js 2.0 应用迁移到 3.0，优先做可安全自动化的依赖/配置/入口/import 改写，剩余复杂项收敛为人工清单。在「升级 Modern.js 大版本、modern.config 报废弃、要从 webpack/pages 迁到 Rspack/routes、自定义 server 报错」时使用。
---

# 迁移单个 Modern.js 应用到 v3

先与用户确定应用的绝对路径 `projectDir`。下列 `scripts/` 路径相对于本 skill，而不是应用。运行 `git -C "$projectDir" status --porcelain`：失败或有输出就停止，请用户先确认目录或自行 commit/stash。不要替用户清理工作区。

只改目标应用。monorepo 的根目录安装及锁文件若超出授权范围，先确认。不要手改锁文件、dist、CHANGELOG、node_modules 或 secret。每步简报 `[X/6] 开始/完成/跳过/失败`。非阻断项记录后继续，阻断时说明步骤、原因和恢复方式。成功步骤按[提交约定](references/commit-changes.md)留存变更。

1. **扫描**：`node scripts/scan-project.mjs "$projectDir"`。读取应用下 `.agents/runs/modernjs-migrate/context.json`。失败就停止，不绕过 Node、项目版本或 workspace 歧义检查。`migrationState=v3` 按续迁处理，不当作全新 v2。
2. **自动改写**：`node scripts/migrate.mjs "$projectDir"`。默认查询最新稳定 v3。需要锁版本或 registry 不可用时，让用户确认目标后传 `--to=<version>`，不要猜版本。成功后读同目录 `report.json`：`changed` 是脚本已改的内容，`manual` 不是。不要照清单重做 codemod，或为“补全”迁移而把 workspace/link/catalog 依赖强改成固定版本。
3. **人工迁移**：只打开命中项的参考，每完成一项单独提交。不确定的保留在人工清单，不当作完成。
   - [入口与运行时](references/migrate-entry.md)：`App.init`、layout 导出、多入口、runtime 合并或上下文别名。`entryType=routes` 时保留 `routes/page.*`、`routes/layout.*`，不改名为 `index.*`，不生成 `src/entry.*` 或 `legacy-*`。
   - [配置兼容](references/migrate-config.md)：`applyBaseConfig` 包装、SSR、webpack 插件、Tailwind 或路由兼容性。
   - [自定义 Server](references/migrate-custom-server.md)：空 `defineServerConfig` 只是骨架，必须核对原中间件或 `afterRender` 的行为。
4. **安装**：`bash scripts/install-deps.sh "$projectDir"`。锁文件有改动时核对范围，再按提交约定加 `--include-lockfiles`。
5. **Lint**：`bash scripts/run-lint.sh "$projectDir"`。失败记录后继续，不因此判定整个迁移失败。
6. **验证与交付**：在应用目录运行 `modern build`，必要时冒烟验证关键路由。汇报成功、跳过、失败、剩余人工项及后续建议。此 skill 不改 tsconfig；需迁到 bundler 基线或升级 TypeScript 6/7 时，建议另用 `modernjs-migrate-tsconfig`。
