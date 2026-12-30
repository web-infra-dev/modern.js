# 公开类型兼容性检查

Type Check 比较 PR 基准提交与当前构建的公开声明。发现变更时，同仓 PR 会收到一条中文评论和 `review: deep` 标签。清除所有发现后会删除旧评论。Fork PR 只写入 Job Summary。检查以影子模式运行，发现变更不会阻断合并。

## 本地使用

在仓库根目录安装依赖，使用 Node.js 22。默认模式读取构建产物，首次运行前执行 `pnpm run prepare`。

```sh
node scripts/check-api-compat/cli.mjs snapshot --out /tmp/api-base.json
node scripts/check-api-compat/cli.mjs check --base /tmp/api-base.json --markdown
node scripts/check-api-compat/cli.mjs snapshot --out /tmp/api-head.json
node scripts/check-api-compat/cli.mjs diff --base /tmp/api-base.json --head /tmp/api-head.json --json
```

`--packages @modern-js/types,@modern-js/runtime` 可缩小范围。`--json` 输出完整的 `breaking` 数组，`--markdown` 输出最多八项发现的评论。锁文件有变化时使用 `--lock-changed`，来自第三方声明的发现会标记为可能由依赖升级引起。

## 检查范围

按工作区清单扫描发布包，优先使用 `publishConfig.exports`，包含默认导出、内部子路径和具名条件入口。快照记录声明目标、文件可用性、符号来源与公开成员。对象只展开一层，类分别记录实例和静态成员。重载按所有签名中最少的必填参数数目比较。

十条规则覆盖子路径或类型入口消失、移除导出、运行时导出变为仅类型、移除属性、属性变为必填或只读、字面量集合收窄、增加必填参数，以及移除类、枚举或命名空间成员。无法可靠解析的声明会跳过相应的结构比较。结果用于定位具体调用方风险，复杂泛型、参数类型和返回值的完整可赋值性仍需人工审阅。

## 历史回放

```sh
node scripts/check-api-compat/cli.mjs snapshot --from-source --ref HEAD --out /tmp/api-source.json
node scripts/check-api-compat/backtest.mjs --out /tmp/modern-api-compat-backtest-500.json
```

`--from-source` 将声明入口映射到源码、随包提交的声明或预编译依赖。`--ref` 从 Git 树批量读取文件，省略时读取工作区。两种模式复用 TypeScript 5.9 的符号遍历逻辑。历史回放使用当前安装的第三方依赖，无法重现旧锁文件对应的 npm 类型变化。

回放从 `6f0a3f7fce` 沿第一父提交选取最近 500 个开发 PR，跳过版本发布提交。每个 PR 记录影响的包、基准和目标清单计算出的下游范围和逐项发现。构建对照使用工作区中的 types、server-core 和 plugin-i18n 声明，运行回放时工作区应位于该结束提交。在 CI 中，只有精确匹配 PR 基准 SHA 的主分支快照才参与比较。
