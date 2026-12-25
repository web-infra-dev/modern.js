# Behavior Verifier 使用与排查指南

## 验证用户可观测结果，不绑定框架内部实现

- 只断言用户能观察到的结果（最终产物、HTTP 响应或真实页面表现），禁止通过读取框架内部临时生成目录（如 `.modern-js`）、内部源码注释、私有字段或断言固定框架内部字符串来证明行为生效。
- 避免将断言写死在无关的样本文案或样式字面量上，优先断言行为本身应满足的结构关系与运行结果。
- 复用仓库已有的测试工具（如 `tests/utils/modernTestUtils`）和当前共享宿主，不新增独立集成目录、不 mock 框架内部模块、不使用 `.skip`。
- 运行前清理陈旧产物，在 `finally` 中关闭浏览器并释放子进程。

## 查阅工具契约

编写绑定、传参或解释门禁错误码前，先运行 `node scripts/behavior-verifier/verify.mjs --help`。需要独立预检或全仓集成兼容性普查时，运行 `node scripts/behavior-verifier/preflight.mjs --help`。这两个入口的 `--help` 是工具契约的唯一最新来源。

## 并行迁移时验证单条行为

按[行为验证清单规范](../../tests/behaviors/README.md)在同一目录中配对存放契约和绑定。自定义目录使用 `--suite <dir>`，旧版汇总文件及 `--behaviors`、`--bindings` 参数已移除。

预检和完整验证优先匹配完整 ID。以下命令只读取 `builder/clean-dist-path.md` 和 `builder/clean-dist-path.json`，即使其他行为的绑定尚未写完也能运行。

```bash
node scripts/behavior-verifier/preflight.mjs --behavior builder/clean-dist-path
node scripts/behavior-verifier/verify.mjs --behavior builder/clean-dist-path
```

未命中完整 ID 时，`--behavior` 会在所有行为的 ID 和标题中查找包含该文本的条目，可能选中多条。全量验证、`--list` 和 `--scan-integration` 都会读取整个目录，检查跨文件问题，如重复标题或缺少契约的绑定。清单和扫描允许契约暂未绑定。

默认将应用副本放在系统临时目录。如果部署打包需要收集本仓库中通过 `workspace:*` 链接的源码包，可在该绑定中设置 `modern.buildInRepo: true`。验证器会在仓库根目录下创建独立的浅层副本，将带 scope 的依赖逐包链接，确保部署追踪器能找到它们。副本在结束时清理，不修改 `TMPDIR`。部署用例仍应只把最终产物搬到仓库外启动，避免从工作区借用运行依赖。

## 并发和时序检查

- Gate 0 和 Gate 1 用 `RACE_ANTI_PATTERN` 拒绝固定等待、写死的正整数端口，以及用 `beforeAll` 启动服务后在本套件或子套件的测试中改文件的做法。检查 `listen(opts)` 时会考虑同一代码块内调用前对 `opts.port` 的直接赋值。可用 `expect.poll` 等待可观察状态，用 `getPort()` 或 `listen(0)` 分配端口。兼容性普查仍允许选择这些目录进行迁移。
- Gate 2 只在基线运行时检查多个测试文件共用的应用。验证器比较运行前后的文件快照，并在平台支持时递归监听写入。快照包含 `node_modules/.modern-js` 和 `node_modules/.cache`，忽略其他依赖。遇到 `SHARED_APP_MUTATION` 时查看 `mutatedPaths`，用 `createIsolatedTestApp` 启动独立副本，结束后清理。
- Gate 6 在基线启动或连接过浏览器时恢复原始应用，保留安全检查并重跑测试。CPU 降速至四分之一，每页的脚本、XHR 和 Fetch 请求依次延迟 1200 至 2950 毫秒，每次递增 350 毫秒，六次后循环。遇到 `TIMING_PERTURBATION_FAILED` 时检查断言和页面错误，例如首屏按钮出现时水合可能尚未完成。

## 失败排查与判断

先预检绑定，再单独运行目标行为。从回执中第一个失败的门禁和对应证据入手，区分对照是否有效、测试是否触发路径、断言能否区分结果：

- `CONTROL_OFF_UNBUILDABLE`：先看编译诊断。改用只关闭目标行为的细粒度开关，让关闭后的应用仍能构建，不把构建失败当成断言有效的证据。
- `MUTANT_NOT_EXECUTED`：先按回执位置核对测试是否真的访问了对应路由、执行了交互或启动了相应阶段。路径没走到时，增加断言也不会命中。
- `MUTANT_SURVIVED`：对照行为表判断这处变化是否影响用户可见结果。若影响，补上能区分前后结果的断言，否则不要为了杀死变异而锁定实现细节。
- `IMPLICIT_SAFETY_VIOLATION`：先定位页面异常、请求错误或水合报错。Chromium 的 `pageErrors` 会为未处理的 Promise 拒绝显示原因、所在 URL，以及“随后已处理”或“截至观察结束仍未处理”。前者也会导致门禁失败，后者只描述观察期间的状态。`allowErrors` 仍匹配原始 Puppeteer 错误文本，不匹配新增的诊断说明。只有负向测试明确预期该事件时才配置最小范围的例外，不要屏蔽其他错误。

## 验证同一条转交路径是否漏传配置字段

有的功能开关只改变配置对象里的字段，不改变 Modern.js 经过的代码路径。此时可用可选的 `mutation` 声明补充 Gate 4 的自动发现，例如：

```json
{
  "mutation": {
    "type": "omitProperty",
    "file": "packages/example/dist/index.mjs",
    "spread": "resolved.tools",
    "property": "feature",
    "expectedAssertion": "configured style is applied"
  }
}
```

- `file` 是实际加载的工作区 JavaScript 模块，路径相对于仓库根目录。先构建目标包。`spread` 是模块内唯一一个对象展开的参数，例如 `{ ...resolved.tools }`。只支持标识符或点分成员链。文件移动或展开变更后需更新绑定，不按行号或模糊匹配回退。
- 每条行为最多声明一项，只支持 `runtime: node` 和 `configReplace` 或 `removeFile` 对照。Node 构建期变异仍可用浏览器断言。候选只改隔离 ON 运行中内存里的模块，复制原展开对象，仅省略指定字段，不改用户配置或磁盘产物。只有实际从副本移除自有可枚举字段才计一次命中。
- `expectedAssertion` 必须是绑定测试文件内一处直接写在 `test` 或 `it` 回调中的 `expect(value, 'label').matcher(...)` 字面量标签。用 Rstest 的结构化错误与栈位置确认失败来自该断言，不把构建、导航、其他断言或清理失败算作检出。Rstest 的报告早于全局清理，故显式变异仅支持无 `globalSetup` 的单一 Rstest 配置。
- 声明后，此候选必须命中且被指定断言检出。其他自动候选的结果不能代替它。未声明 `mutation` 时，仍按原自动变异规则判断。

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
