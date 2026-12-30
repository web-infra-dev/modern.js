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

## modern/prefer-target-files

在 `packages/runtime/plugin-runtime/src` 下的运行时代码中，如果浏览器和服务端各有一套实现，请把默认实现放在 `Foo.tsx`，服务端实现放在 `Foo.node.tsx`，统一导入 `./Foo`。普通模块同理使用 `.ts`。可参考 `router/runtime/DeferredDataScripts`。

CLI 可以在同一进程中生成两端入口，因此本规则跳过各级 `cli` 目录。

规则检查三元表达式、两侧都返回值的 `if/else`，以及提前返回后紧跟另一个 `return` 的写法。以下两个条件同时成立时报告错误。

- 条件直接检查 `process.env.MODERN_TARGET`、`typeof window`、`typeof document`，或直接调用无参数的 `isBrowser()`、`isServer()`、`isNode()`。支持用 `&&`、`||` 组合这些环境判断，混合业务开关的条件不报错。
- 两侧都提供函数表达式、箭头函数、React 的 `forwardRef` 或 `memo` 调用或动态导入（含 `.then(...)`）之一。

单侧 DOM 操作、`tree.isNode()` 等对象方法判断和普通 `createXxx` 调用不触发规则。`MODERN_SSR_ENV` 还会为 Node 上的 RSC 选择 Edge 流实现，不能直接用 Worker 后缀替代。规则根据语法和调用名称判断，不追踪变量别名或推断返回类型。
