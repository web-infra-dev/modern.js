---
name: behavior-verifier
description: 编写、审查 Modern.js 行为测试，配置验证绑定，或根据五道门禁生成的验证回执定位失败原因。
---

## 1. 行为与绑定

人工维护的 `behaviors.md` 定义四列：要验证的行为、必须做到的（该干什么）、绝不能出现的（不能干什么）、适用形态。按适用形态选择构建产物、HTTP 响应或真实页面等观测点。测试需要断言正向结果并覆盖行为专属的禁止结果。全局浏览器守卫只覆盖下文列出的三类事件。

`bindings.json` 的每个键与行为标题逐字对应。每项提供仓库相对路径 `appDir` 和 `testFile`。默认以应用为复制范围，测试位于应用外时通过 `fixtureRoot` 指定共同的测试宿主。按以下字段配置验证：

- `runtime` 默认 `node`。浏览器覆盖率使用 `browser`。
- 可选 `configFile` 指定应用目录内的构建配置文件（默认 `modern.config.ts`），用于选择默认对照文件和 Gate 5 矩阵配置。Node 绑定测试负责使用该配置启动应用。
- 可选 `testNamePattern` 用正则表达式筛选同一测试文件中归属当前行为的用例，避免多行为共享测试文件时重复执行无关用例。
- `control.type` 为 `configReplace` 时提供 `from` 和 `to`，前者在原文件中必须只出现一次。文件 `file` 默认为 `configFile`（或 `modern.config.ts`），也可指定应用目录内的其他相对路径。只替换行为开关。
- `control.type` 为 `removeFile` 时提供应用目录内的相对路径 `file`，在 OFF 对照中临时移除该约定式文件并在 ON 时恢复。
- `control.type` 为 `routeDiff` 时提供浏览器对照路径 `on`、`off`。两次采集共用原配置。无对照时使用 `{"type":"none"}`。
- 可选字符串数组 `ignoreUrls` 按 URL 忽略预期的 HTTP 错误，默认忽略路径 `/favicon.ico`。`allowErrors` 匹配预期异常、Hydration 消息或「状态码 URL」。普通字符串按子串匹配，正则写作 `/表达式/i`。例外应限定到负向测试预期的事件。
- 可选 `matrix` 数组中的每项包含唯一的 `name` 和 `configAppend`。后者是添加到默认导出的配置对象（或配置函数的对象实参）中的属性片段。每个变体都从原始 ON 配置开始。

## 2. 验证用户可观测结果，不绑定框架内部实现

- 禁止通过读取框架内部临时生成目录、内部源码注释、私有字段或断言固定框架内部字符串来证明行为生效。
- 避免将断言写死在无关的样本文案或样式字面量上，优先断言行为本身应满足的结构关系与运行结果。
- 复用仓库已有的测试工具和当前共享宿主，不新增独立集成目录、不 mock 框架内部模块、不使用 `.skip`。
- 每次测试运行前注意清理陈旧构建产物，并在 `finally` 中释放子进程与浏览器资源。

## 3. 执行与反例

运行 `node scripts/behavior-verifier/verify.mjs` 时，全表的行为与绑定须一一对应。传入 `--behavior <标题子串>` 时，先匹配行为表中的标题，所有匹配项都需要绑定，其他行为可暂缺绑定。两种模式都会拒绝行为表中没有对应标题的绑定。

默认 `--format json` 仅向 stdout 输出单个完整 JSON 对象（包含顶层 `ok` 与每条行为的 `gates`、`mutants`、`survivedMutants`、`failure`），方便程序解析。传入 `--format text` 则只输出人类可读的门禁回执与变异摘要，不输出 JSON。每个行为按顺序执行，首次失败即结束该行为，失败时读取 `failure` 的 `gate`、`code` 和 `evidence`。

`--concurrency <N>` 控制 Gate 4 同时运行的变异数，默认 `3`，传入 `--concurrency 1` 可串行执行。仅在运行变异时，Puppeteer 默认等待缩短至 5 秒，导航默认超时缩短至 15 秒，测试显式指定的超时仍然有效。

1. **Anti-Cheat** 用 Babel 检查测试源文件。处理 `FORBIDDEN_TEST_PATTERN` 时移除跳过、聚焦或待办标记。`INTERNAL_COUPLING` 指向读取内部临时目录、模拟内部模块或直接导入包私有源码的位置。
2. **Baseline (ON)** 在隔离副本中用零重试执行绑定测试。`BASELINE_FAILED` 表示运行或断言失败。`IMPLICIT_SAFETY_VIOLATION` 表示测试通过，但 Puppeteer 页面出现未捕获异常、HTTP 状态码 ≥ 400 或 React Hydration 控制台错误。
3. **Control (OFF)** 替换配置、清理产物并重跑同一测试。`CONTROL_OFF_PASSED` 表示关闭行为后断言依然通过。`CONTROL_OFF_INVALID` 表示未能应用对照或未得到已执行测试失败的证据。路径对照和无对照模式跳过此门。
4. **Auto-Mutation** Node 绑定在 ON 和 OFF 下分别运行绑定测试，采集测试实际触发的构建、开发服务和生产服务（build、dev、serve）及其子进程的 V8 覆盖率。浏览器绑定使用 `configReplace` 或 `removeFile` 时也分别运行绑定测试，采集悬停、点击、导航等交互触发的脚本覆盖率和源码映射。`routeDiff` 则分别访问 `control.on` 和 `control.off` 指定的路径进行采集。两种运行时都优先根据代码执行与否选择 AST 变异，无候选时再比较执行次数。`CONTROL_OFF_UNBUILDABLE` 表示 OFF 对照导致应用构建或编译失败，请根据编译诊断改用能成功编译的细粒度开关。每个变异须命中并运行测试。`MUTATION_RUN_FAILED` 表示执行或命中证据不完整，`NO_MUTANT_KILLED` 表示未杀死任何变异。`MUTANT_SURVIVED` 逐项报告存活变异，结合用户可见结果判断能否加强断言。无对照模式跳过此门。
5. **Matrix** 逐个应用配置变体，清理产物后重跑基线测试和页面守卫。`MATRIX_VARIANT_FAILED` 的证据标明变体和失败原因。未配置变体时跳过。
