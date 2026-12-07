# 仓库 lint 规则

本目录的本地插件通过根目录 `rstack.config.mts` 注册，由 `pnpm lint` 和 `pnpm check` 统一执行。

## modern/no-unused-destructuring

现有 `@typescript-eslint/no-unused-vars` 负责普通未使用绑定。本规则补充检查以 `_` 开头的对象解构绑定，避免通过重命名来掩盖无用解构。

- `matches: _matches` 没有被读取时报告错误，局部变量和函数参数都适用。
- 同层 rest 绑定被读取或对外导出时，允许通过兄弟属性排除字段，例如 `{ password: _password, ...safe }`。
- 未被使用的 `_rest` 不会使兄弟属性获得豁免。
- 嵌套对象分别检查，外层 rest 不能豁免内层无用绑定。
- 实际读取、闭包捕获、对外导出和纯类型声明不报告错误。
- 完整 `_args` 参数、数组占位和赋值解构不属于新增规则的检查范围。

规则只报告问题，不自动删除字段或参数。函数的参数数量、属性读取及默认值求值都可能有实际行为，例如 loader 的参数数量会影响数据预取。

## Markdown / MDX 正文标点

`pnpm lint:md-prose` 检查相对 `HEAD` 新增或修改的 `.md` 和 `.mdx` 行，包括未忽略的未跟踪文件。只报告正文的英文分号，不自动修复。未变更的行不需要清理。代码、链接目标、HTML entity、YAML front matter 和 MDX 表达式不是正文。

- 只检查即将提交的内容：`pnpm lint:md-prose --staged`。
- 对比两个版本：`pnpm lint:md-prose --base REV --head REV`。省略 `--head` 时使用 `HEAD`。要检查本地分支相对主分支的改动，可运行 `pnpm lint:md-prose --base "$(git merge-base origin/main HEAD)"`。
- PR CI 比较事件的目标分支 SHA 和检出的合并候选版本，合并队列使用事件的 base 和 head。

检查器按文档站的 Markdown 或 MDX 语法解析完整文件，再筛选变更行。Markdown 的原始 HTML 块作为整体跳过，不解释其中的文本。如果变更行含英文分号且 MDX 解析失败，会报告语法错误，而不是把代码当作正文。
