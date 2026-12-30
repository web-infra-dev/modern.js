# Behavior Verifier 使用与排查指南

## 验证用户可观测结果，不绑定框架内部实现

- 只断言用户能观察到的结果（最终产物、HTTP 响应或真实页面表现），禁止通过读取框架内部临时生成目录（如 `.modern-js`）、内部源码注释、私有字段或断言固定框架内部字符串来证明行为生效。
- 避免将断言写死在无关的样本文案或样式字面量上，优先断言行为本身应满足的结构关系与运行结果。
- 复用仓库已有的测试工具（如 `tests/utils/modernTestUtils`）和当前共享宿主，不新增独立集成目录、不 mock 框架内部模块、不使用 `.skip`。
- 运行前清理陈旧产物，在 `finally` 中关闭浏览器并释放子进程。

## 查阅工具契约

编写绑定、传参或解释门禁错误码前，先运行 `node scripts/behavior-verifier/verify.mjs --help`。需要独立预检或全仓集成兼容性普查时，运行 `node scripts/behavior-verifier/preflight.mjs --help`。各入口的 `--help` 提供当前命令选项。

## 并行迁移时验证单条行为

按[行为验证清单规范](../../tests/behaviors/README.md)在同一目录中配对存放契约和绑定。自定义目录使用 `--suite <dir>`，旧版汇总文件及 `--behaviors`、`--bindings` 参数已移除。

预检和完整验证优先匹配完整 ID。以下命令只读取 `builder/clean-dist-path.md` 和 `builder/clean-dist-path.json`，即使其他行为的绑定尚未写完也能运行。

```bash
node scripts/behavior-verifier/preflight.mjs --behavior builder/clean-dist-path
node scripts/behavior-verifier/verify.mjs --behavior builder/clean-dist-path
```

未命中完整 ID 时，`--behavior` 会在所有行为的 ID 和标题中查找包含该文本的条目，可能选中多条。全量验证、`--list` 和 `--scan-integration` 都会读取整个目录，检查跨文件问题，如重复标题或缺少契约的绑定。清单和扫描允许契约暂未绑定。

默认将应用副本放在系统临时目录。如果部署打包需要收集本仓库中通过 `workspace:*` 链接的源码包，可在该绑定中设置 `modern.buildInRepo: true`。验证器会在仓库根目录下创建独立的浅层副本，将带 scope 的依赖逐包链接，确保部署追踪器能找到它们。副本在结束时清理，不修改 `TMPDIR`。部署用例仍应只把最终产物搬到仓库外启动，避免从工作区借用运行依赖。

## 用临时反例审核断言

例如，测试可能通过了所有门禁，但只能确认容器可见。让应用把正文放进隐藏的子元素，保留容器大小和原始文字，再检查同一组测试能否识别用户看不到正文。

```bash
node scripts/behavior-verifier/counterexample.mjs --help
node scripts/behavior-verifier/counterexample.mjs \
  --behavior server/dev-string-ssr-deferred-regions \
  --patch /tmp/hidden-text.patch
```

使用默认清单中的完整 ID。把临时副本中的改动保存成带上下文的统一 diff，文件头使用 `--- a/tests/integration/...` 和 `+++ b/tests/integration/...`。可用普通的 `diff -u --label "a/$file" --label "b/$file" "$file" "$copy"` 生成，两个文件不同时 diff 返回 1。一次只验证一个假设。补丁只能编辑 `modern.appDir` 内已有的应用文本文件，不得改测试、依赖、构建输出或通过符号链接改文件。补丁中的代码会以当前用户身份执行，共享工作区依赖，仅运行可信补丁。

命令先预检绑定，在两个独立副本上分别运行原测试和应用补丁后的同一组测试，退出时移除副本。只执行基线和反例，不计入 Gate 4，也不替代完整验证。标准输出为一份 JSON，包含行为 ID、文件列表、用例名、错误消息、调用栈和浏览器异常证据。按 `status` 解读结果：

| 状态              | 退出码 | 审核动作                                                              |
| ----------------- | ------ | --------------------------------------------------------------------- |
| `SURVIVED`        | 0      | 原测试仍通过。另行确认用户确实遇到了契约禁止的结果，再判定漏检。      |
| `TEST_FAILED`     | 0      | Rstest 报告断言失败。核对具体用例、位置和实际值，排除钩子和无关断言。 |
| `BASELINE_FAILED` | 1      | 正常应用运行异常，未执行反例。先排查基线。                            |
| `INVALID`         | 1      | 检查补丁、用例选择、构建、超时和浏览器错误。不得据此宣称检出回归。    |

审核完成前将补丁留在临时目录。修正测试后重放同一补丁，核对目标断言，再完整验证受影响的行为。PR 只记录反例和证据。

## 独立验证 Framework 并发稳定性（Gate 7）

在仓库根目录安装依赖、构建工作区并安装 Puppeteer 浏览器后执行。

```bash
node scripts/behavior-verifier/verify-concurrency.mjs --workers 4 --rounds 3
```

默认执行三轮，省略 `--workers` 时沿用 `tests/rstest.config.mts` 的并行度。每轮以独立进程在同一工作区运行完整 Framework 测试，明确设定 `retry: 0`，保留 Rstest 的文件调度顺序。普通 `verify.mjs` 不触发此检查。单独的 Adapter 套件仍按 CI 流程运行。

任一轮出现失败、重试、跳过、待办、未捕获错误、空集合、缺失文件或跨轮用例清单变化，命令最终退出码为 1。继续完成余下轮次，便于统计复现频率。全部通过也只能说明本次调度下未复现竞争。

控制台打印临时目录。查看其中的 `report.json` 获取失败次数、执行顺序、每个文件耗时和每轮结果。通过 `round-N.log` 排查具体异常。在 macOS 和 Linux 上，每秒通过 `ps` 采样子进程树，估算 CPU 秒数与 RSS 峰值。短生命周期进程可能漏计，共享内存可能重复计算。工具不限制资源，性能对照须在外部固定 CPU、内存和缓存条件。

## 并发和时序检查

- Gate 0 和 Gate 1 用 `RACE_ANTI_PATTERN` 拒绝固定等待、写死的正整数端口，以及用 `beforeAll` 启动服务后在本套件或子套件的测试中改文件的做法。检查 `listen(opts)` 时会考虑同一代码块内调用前对 `opts.port` 的直接赋值。可用 `expect.poll` 等待可观察状态，用 `getPort()` 或 `listen(0)` 分配端口。兼容性普查仍允许选择这些目录进行迁移。
- Gate 2 只在基线运行时检查多个测试文件共用的应用。验证器比较运行前后的文件快照，并在平台支持时递归监听写入。快照包含 `node_modules/.modern-js` 和 `node_modules/.cache`，忽略其他依赖。遇到 `SHARED_APP_MUTATION` 时查看 `mutatedPaths`，用 `createIsolatedTestApp` 启动独立副本，结束后清理。
- Gate 6 在基线启动或连接过浏览器时恢复原始应用，保留安全检查并重跑测试。CPU 降速至四分之一，每页的脚本、XHR 和 Fetch 请求依次延迟 1200 至 2950 毫秒，每次递增 350 毫秒，六次后循环。遇到 `TIMING_PERTURBATION_FAILED` 时检查断言和页面错误，例如首屏按钮出现时水合可能尚未完成。

## Gate 4 如何选择变异并判断结果

验证器比较启用行为（ON）和关闭行为（OFF）时的运行情况，自动选择变异位置。每次只改一处，在 ON 配置下重新运行测试。

- **代码覆盖率**：先根据两次运行走过的不同代码路径生成候选。若没有找到候选，再比较执行次数。
- **运行时数据**：即使代码路径相同，传递的数据也可能不同。目前仅比较 Node 直接加载的工作区模块中，两次运行都执行过的同一处对象展开。验证器按 ON 和 OFF 分别汇总展开的字段名，为每个仅在 ON 出现的字段生成一个 `omitProperty` 候选。字段值的变化不会触发这类变异。

Gate 4 通过只说明至少一个变异被检出。要确认测试能否发现某个具体回归，在 JSON 报告的 `mutants` 中按 `mutantId` 找到对应变异，查看命中次数（`hitCount`）和结果（`status`）。对于 `omitProperty`，只有实际从展开副本中删除字段才算命中。

- `killed`：变异已命中，测试失败。核对失败断言是否对应目标行为。
- `survived`：变异已命中，测试仍通过。
- `not_executed`：变异未命中，无法判断测试能否检出它。

## 失败排查与判断

先预检绑定，再单独运行目标行为。从回执中第一个失败的门禁和对应证据入手，区分对照是否有效、测试是否触发路径、断言能否区分结果：

- `CONTROL_OFF_UNBUILDABLE`：先看编译诊断。改用只关闭目标行为的细粒度开关，让关闭后的应用仍能构建，不把构建失败当成断言有效的证据。
- `MUTANT_NOT_EXECUTED`：先按回执位置核对测试是否真的访问了对应路由、执行了交互或启动了相应阶段。路径没走到时，增加断言也不会命中。Node 的命中计数包含 `module.register()` 的异步 loader 线程。无论在哪个线程，仅加载变异模块都不算命中。
- `Node bundle coverage comparison skipped`：发现 Node 变异时，验证器在执行进程中保留工作区内生成脚本与 source map 的配对，测试结束后可照常清理应用。若任一模式缺少该配对，先按提示核对该进程是否继承验证环境，以及对应生成文件与 map 在加载时是否一致。验证器不会把缺失当成零次执行，仍保留独立的直接源码覆盖。
- `MUTANT_SURVIVED`：对照行为表判断这处变化是否影响用户可见结果。若影响，补上能区分前后结果的断言，否则不要为了杀死变异而锁定实现细节。
- `IMPLICIT_SAFETY_VIOLATION`：先定位页面异常、请求错误或水合报错。Chromium 的 `pageErrors` 会为未处理的 Promise 拒绝显示原因、所在 URL，以及“随后已处理”或“截至观察结束仍未处理”。前者也会导致门禁失败，后者只描述观察期间的状态。`allowErrors` 仍匹配原始 Puppeteer 错误文本，不匹配新增的诊断说明。只有负向测试明确预期该事件时才配置最小范围的例外，不要屏蔽其他错误。

## 用变异实验改进单测

编写单测时，可以指定同一个包内的源码和 Rstest 测试文件，检查哪些逻辑变化能被当前断言识别。无需行为清单或额外的覆盖率插件。

```bash
node scripts/behavior-verifier/verify-unit.mjs \
  --source packages/toolkit/utils/src/cli/path.ts \
  --test packages/toolkit/utils/tests/removeSlash.test.ts \
  --testNamePattern 'should remove slash$'
```

路径相对于当前工作目录。`--testNamePattern`（`-t`）使用 Rstest 的名称正则，可省略以运行整个文件。多个匹配用例共同参与验证。

基线运行在源码中记录函数入口。只要一个函数被调用，就对它的完整函数体生成候选，包括未走到的分支。嵌套函数按各自的调用情况选择。模块初始化和测试准备期间的调用也会计入。支持的变异包括条件取反、替换运算符、改变返回值、移除 await、跳过调用以及移除正则中的锚点和量词。每轮只改一处，在新的临时包副本中运行。副本链接现有依赖，仍需先构建测试依赖的工作区包。绝对路径和外部服务的副作用不受副本隔离。

正常完成时 stdout 输出一份 JSON，`ok: true` 表示实验运行成功。检查 `functionsEntered` 和 `summary.total`，零个候选无法判断单测是否有效。

- `summary.killed` 统计执行到变异表达式并且测试失败的次数。
- `survivedMutants` 列出执行后测试仍通过的变异。先判断行为差异是否有意义，再考虑补充输入或断言。上例移除正则的 `^` 后，原用例仍能通过。增加 `removeSlash('a/b')` 应返回 `'a/b'` 的断言可以识别这个错误。
- `notExecutedMutants` 列出未执行的变异。检查该分支是否需要其他输入。

存在存活或未执行的变异时退出码仍为 0。参数无效、没有匹配的用例、基线失败、源码未加载或运行异常时，退出码为 1，查看 `failure.message`。该命令用于辅助改进单测，不设变异得分门槛。
