# Skill 验收

从仓库根目录运行。每个入口用临时项目检验已安装脚本的行为，断言失败时返回非零状态。

| 场景                                       | 命令                                    |
| ------------------------------------------ | --------------------------------------- |
| v2 应用迁到 v3                             | `node tests/skill/run.mjs`              |
| 为 v3 应用启用特性                         | `node tests/skill/feature-enable.mjs`   |
| 迁移 tsconfig 并编译客户端、加载服务端产物 | `node tests/skill/migrate-tsconfig.mjs` |

编译验收会从 npm 安装脚本中固定的 TypeScript 版本。已有输入的来源见 [fixtures](./fixtures/README.md)。
