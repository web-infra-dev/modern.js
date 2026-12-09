---
name: behavior-verifier
description: 编写、审查 Modern.js 行为测试，配置验证绑定，或根据五道门禁生成的验证回执定位失败原因。
---

## 1. 行为与绑定

人工维护的 `behaviors.md` 定义四列：要验证的行为、必须做到的（该干什么）、绝不能出现的（不能干什么）、适用形态。按适用形态选择构建产物、HTTP 响应或真实页面等观测点。测试需要断言正向结果并覆盖行为专属的禁止结果。全局浏览器守卫只覆盖下文列出的三类事件。

`bindings.json` 的每个键与行为标题逐字对应。每项提供仓库相对路径 `appDir` 和 `testFile`。默认以应用为复制范围，测试位于应用外时通过 `fixtureRoot` 指定共同的测试宿主。按以下字段配置验证：

- `runtime` 默认 `node`。浏览器覆盖率使用 `browser`。
- `control.type` 为 `configReplace` 时提供 `from` 和 `to`，前者在原文件中必须只出现一次。文件 `file` 默认为 `modern.config.ts`，也可指定应用目录内的其他相对路径。只替换行为开关。浏览器绑定另用 `visits.on` 和 `visits.off` 指定对应配置下的访问路径。
- `control.type` 为 `routeDiff` 时提供浏览器对照路径 `on`、`off`。两次采集共用原配置。无对照时使用 `{"type":"none"}`。
- 可选字符串数组 `ignoreUrls` 按 URL 忽略预期的 HTTP 错误，默认忽略路径 `/favicon.ico`。`allowErrors` 匹配预期异常、Hydration 消息或「状态码 URL」。普通字符串按子串匹配，正则写作 `/表达式/i`。例外应限定到负向测试预期的事件。
- 可选 `matrix` 数组中的每项包含唯一的 `name` 和 `configAppend`。后者是添加到默认导出的配置对象（或配置函数的对象实参）中的属性片段。每个变体都从原始 ON 配置开始。

## 2. 验证用户可观测结果，不绑定框架内部实现

- 禁止通过读取框架内部临时生成目录、内部源码注释、私有字段或断言固定框架内部字符串来证明行为生效。
- 避免将断言写死在无关的样本文案或样式字面量上，优先断言行为本身应满足的结构关系与运行结果。
- 复用仓库已有的测试工具（如 `tests/utils/modernTestUtils`）和当前共享宿主，不新增独立集成目录、不 mock 框架内部模块、不使用 `.skip`。
- 每次测试运行前注意清理陈旧构建产物，并在 `finally` 中释放子进程与浏览器资源。

## 3. 执行与反例

运行 `node scripts/behavior-verifier/verify.mjs`，或用 `--behavior <标题子串>` 筛选。每个行为按顺序执行，首次失败即结束该行为。回执列出实际执行和跳过的门禁，失败时读取 JSON 的 `gate`、`code` 和 `evidence`。

1. **Anti-Cheat** 用 Babel 检查测试源文件。处理 `FORBIDDEN_TEST_PATTERN` 时移除跳过、聚焦或待办标记。`INTERNAL_COUPLING` 指向读取内部临时目录、模拟内部模块或直接导入包私有源码的位置。
2. **Baseline (ON)** 在隔离副本中用零重试执行绑定测试。`BASELINE_FAILED` 表示运行或断言失败。`IMPLICIT_SAFETY_VIOLATION` 表示测试通过，但 Puppeteer 页面出现未捕获异常、HTTP 状态码 ≥ 400 或 React Hydration 控制台错误。
3. **Control (OFF)** 替换配置、清理产物并重跑同一测试。`CONTROL_OFF_PASSED` 表示关闭行为后断言依然通过。`CONTROL_OFF_INVALID` 表示未能应用对照或未得到已执行测试失败的证据。路径对照和无对照模式跳过此门。
4. **Auto-Mutation** 从 ON/OFF 的 Node V8 覆盖率或浏览器脚本覆盖率与源码映射中选取 AST 变异。每个变异须命中并运行测试。`MUTATION_RUN_FAILED` 表示执行或命中证据不完整，`NO_MUTANT_KILLED` 表示未杀死任何变异。`MUTANT_SURVIVED` 逐项报告存活变异，结合用户可见结果判断能否加强断言。无对照模式跳过此门。
5. **Matrix** 逐个应用配置变体，清理产物后重跑基线测试和页面守卫。`MATRIX_VARIANT_FAILED` 的证据标明变体和失败原因。未配置变体时跳过。
