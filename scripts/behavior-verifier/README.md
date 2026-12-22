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

## 第三方生成样式的局部反例（可选）

Gate 4 默认变异框架代码。如果样式由外部工具生成，ON/OFF 的覆盖差异可能只选中与页面无关的文件监听器。仅对这类项目，经契约审查后可声明 `styleMutation`。这是独立的局部反例验证，不是自动变异失败后的兜底，也不算作框架变异命中。

例如，页面分别展示主色和副色。保持插件及主题开启，只把副色色块的工具类换成主色。即使主色仍正确，测试也应在副色色块的颜色断言处失败：

```json
"styleMutation": {
  "file": "src/App.jsx",
  "from": "bg-secondary",
  "to": "bg-primary",
  "assertion": "bg-secondary"
}
```

`from` 必须在应用 `src/` 的静态 JSX `className` 或从 `twin.macro` 默认导入的无插值标签模板中恰好匹配一个完整词。`to` 也是一个非空词。不能改测试、依赖或插件开关。Gate 3 仍须用独立的 OFF 对照，其目标也限于应用 `src/` 的 JS/TS 源文件或根目录的 Modern.js、PostCSS、Tailwind 配置文件，不能穿过符号链接。两次负向运行都要成功编译、使用真实浏览器，且只有一个用例因断言失败。局部反例必须命中 `expect(实际值, '标签')` 的指定标签，构建报错、页面异常、错误的断言或原测试仍绿都不算通过。仅支持能从源码定位到内联测试回调的用例，缺少正文调用位置时不会把钩子失败当成验证证据。两次运行都必须提供同一用例的实际值与期望值，且两组比较不能相同，不能只靠改空格或换错误文案把同一个失败算两次。JSON 回执分别保留两个失败的比较值，不将局部反例计入 `mutants` 或 `hitCount`。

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
