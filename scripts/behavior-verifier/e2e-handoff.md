# Framework E2E 提速实验

## 2026-12-31 本机复测

当前分支 `perf/e2e-mac` 已基于 `971ffff274` 重放前一轮提交。新 main 增加开发服务锁测试，Framework 现在有 86 个文件、452 条用例，Adapter 有 3 条。以下结果只适用于这台 Mac。未改 GitHub Actions 的触发条件，未在 Linux 或 Windows 跑本轮实验。

### 五步计时

表中成功样本均使用新副本，Turbo 30/30 命中，pnpm 和 Puppeteer 已预热，Playwright 目录初始为空。按执行顺序计时，包含 Adapter 的浏览器下载，不含 CI 排队、检出和单独的 Gate 7。时间单位为秒。

| 版本 | install | prepare | Puppeteer | Framework | Adapter | 合计 | Framework 峰值 RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| main 复跑 | 11.32 | 4.79 | 0.21 | 586.77 | 23.62 | 626.71 | 7.97 GiB |
| 4 workers | 10.52 | 4.34 | 0.18 | 244.98 | 12.88 | 272.90 | 7.96 GiB |
| 5 workers 第一次 | 11.19 | 4.60 | 0.24 | 233.54 | 11.55 | 261.12 | 8.48 GiB |
| 5 workers 第二次 | 9.92 | 4.37 | 0.20 | 229.68 | 12.97 | 257.14 | 8.26 GiB |

5 workers 两次平均 259.13 秒，比 main 成功样本缩短 58.7%。按进程树采样，Framework 估计消耗的 CPU 时间从 1,230 秒降至 875 和 867 秒。峰值 RSS 最多增加约 0.51 GiB。main 默认 50% workers、retry 1，候选关闭 retry。macOS 候选还改变了 Puppeteer 的浏览器形态、通信方式和子进程编译缓存，因此该差值不能全部归因于并行。首次 main 跑了 440/452，Routes 断连后重试也失败。该轮热缓存 prepare 用时 41.39 秒，Adapter 用时 140.79 秒，说明缓存命中和下载体积不能完全预测耗时。

### 并行与稳定性

每个 worker 数都在上述候选副本中用独立 Gate 7 验证。每轮启用新 Rstest 进程，复用上轮留下的工作目录和缓存。表中耗时仅包含 Framework。RSS 取外部限速脚本约 25 ms 采样值，可能重复计算共享页。

| workers | 第 1 轮 | 第 2 轮 | 第 3 轮 | 中位数 | 峰值 RSS | 结果 |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 4 | 312.30 s | 293.42 s | 270.22 s | 293.42 s | 7.73 GiB | 3 × 452 通过 |
| 5 | 224.06 s | 225.40 s | 224.06 s | 224.06 s | 8.26 GiB | 3 × 452 通过 |

本机选用 5 workers，其他系统仍为 4 workers。两组共 6 轮，逐条核对用例名一致。5 workers 中位数比 4 workers 快 69.35 秒，代价是采样峰值增加约 0.53 GiB。先测 4，再测 5，顺序和缓存可能影响差值。通过 Gate 7 只代表本次三轮无失败、无跳过、无重试且清单一致。五分钟是端到端目标，不能把一次五步成功或 Gate 7 通过解读成每次都能在五分钟内完成。

### 改动与证据

- RSC 从深链返回首页时，等待用户布局可见且 `data-hydrated="true"`。临时试验中，有一条后台请求未完成时，布局 1.14 秒已水合，同一文档返回首页也得到客户端数据，`networkidle0` 却在 30 秒超时。能证明这种等待会误报，无法追溯旧失败是哪条请求引起的。保留初始 HTML、水合后服务端值、深链导航、客户端值和同文档断言。
- 最新 `rsc/ssr-route-home-loader-navigation` 通过 preflight 和 Gate 1–6，移除客户端 loader 的反向验证按预期失败。73 个变异中 10 个被检出、63 个存活。验证器因 ON 和 OFF 的 Node 脚本快照不完整而跳过 bundle 覆盖率比较。上一轮的 17 个 ID 见下文，未在新基准逐个重跑。
- macOS 使用与行为验证器相同的 Chrome Headless Shell 和 DevTools 管道，保留显式 `PUPPETEER_EXECUTABLE_PATH`，未安装 Shell 时沿用 Puppeteer 的浏览器选择。让框架测试的 Node 子进程共用编译缓存。未隔离各项的净收益。完整 Chrome 加管道的探索轮进度异常缓慢，425 秒后中止。旧基准上 6 workers 使用 Shell 和 WebSocket 时有 15 条断连相关失败。浏览器、基准和并行度均不同，不能据此判定根因。
- Adapter 用 `playwright install --only-shell chromium`。本机冷缓存只下载了 99 MiB 的 Headless Shell 和 FFmpeg，省去另一个 185.8 MiB 的完整 Chrome 包。仍执行原来的 3 条测试。若后续改为有头模式或指定完整浏览器通道，需要相应调整安装步骤。

测试治理（工作区和基准分支差异）、改动文件 lint、格式检查、Rstest 配置类型检查均通过。

### 本机复验入口

Apple M5 Pro，macOS arm64，Node 22.22.3，pnpm 10.13.1。4 核、16 GiB，设置 `CI=true`、`GITHUB_ACTIONS=true`、`RAYON_NUM_THREADS=4`、`TOKIO_WORKER_THREADS=4`、`GOMAXPROCS=4`。未设置 `BUN_BIN`、外部浏览器路径或外部编译缓存。用 Node 预加载模拟可见资源，每约 25 ms 采样子进程树，CPU 超额时短暂停止再恢复，RSS 超额则终止。下列命令本身不限制资源，五步需在干净副本中串行执行。每组使用独立的空 `PLAYWRIGHT_BROWSERS_PATH`。

```bash
pnpm install --ignore-scripts --frozen-lockfile
pnpm run prepare
(cd tests/node_modules/puppeteer && npm run postinstall)
pnpm run test:framework
(cd tests && pnpm run test:rstest-adapter)
```

五步完成后再执行稳定性检查。不要同时运行两组或启动变异验证器。

```bash
node scripts/behavior-verifier/verify-concurrency.mjs --workers 4 --rounds 3
node scripts/behavior-verifier/verify-concurrency.mjs --workers 5 --rounds 3
```

---

## 2026-12-30 历史实验和 Linux 复现步骤

以下固定版本、用例计数和进度均为上一轮记录。若在 Linux 比较本轮变更，请使用 `971ffff274` 和包含本轮改动的候选版本，核对 86 个文件、452 + 3 条用例。浏览器和编译缓存的 macOS 专用配置不会自动在 Linux 启用。

2026-12-30 · 分支 `perf/e2e-concurrency` · 基准 `d670b5430a` · 实验代码 `72415cf3c3`

目标是让 PR 尽早发现回归。先确保全量并行稳定，再看 Linux 单个 job 的五步执行时间能否压到 **300 秒**。排队、检出、缓存下载和额外的稳定性验证不计入五步。当前没有修改 CI 触发条件，也没有决定是否让 main 重跑。

### 三阶段进度

| 阶段 | 已完成 | 待完成 |
| --- | --- | --- |
| 1. 独立 Gate 7 | `f591cdd4d5` 新增 [独立 CLI](README.md#独立验证-framework-并发稳定性gate-7)。每轮新进程、全量 Framework、关闭 retry，核对用例清单并保存日志。临时对照覆盖失败、跳过、重试和跨轮清单变化。单行为验证不触发它 | Linux 上核对实际 workers 和三轮报告 |
| 2. 并行稳定性 | `tests/rstest.config.mts` 从 50% 和 1 次重试改成 4 workers 和 0 次重试。修复端口分配，MF 改用公共工具，BFF 两次访问分别开页面 | 在 4 核、16 GiB 下验证三轮。BFF 超时根因尚未证实 |
| 3. 合并与提速 | app-csr、routes-csr、routes-ssr 各自共享一个开发服务。deploy 两个 Node 场景共享产物，独立启动。Routes 独立入口等 load 和可见内容。保留独立用例和断言 | Linux 同机对照，按耗时热点继续优化，5 分钟尚未达成 |

实验开始后远端 main 又合入 `971ffff274`（#8809），新增开发服务锁和 `tests/integration/dev-server/tests/lock.test.ts`。先在干净副本复现下文固定版本。要评估最新 main 时，在独立分支把实验提交 rebase 到新基准，重新测两边并核对新增用例。不要沿用旧计数或直接跨系统比较。

### Linux 接手步骤

在完整 Git 仓库根目录用 Bash 运行。准备 Node 22.x、pnpm 10.13.1、Python 3、util-linux、procps、Chromium 系统依赖。以下命令假定 Linux 使用 cgroup v2 且 systemd 用户会话可设置 CPU、内存和 swap 上限。没有权限时可改用独占的 4 vCPU、16 GiB Linux runner，在相同资源上执行两组。不要在共享主机上只靠设置 workers 模拟 CPU 配额。

#### 1. 固定资源与版本

```bash
git fetch origin main perf/e2e-concurrency
git switch perf/e2e-concurrency
git merge --ff-only origin/perf/e2e-concurrency
git log -3 --oneline
node -v
pnpm -v
uname -a
lscpu
systemd-run --user --scope -p CPUQuota=400% -p MemoryMax=16G -p MemorySwapMax=0 bash
```

在新 shell 中完成以下步骤。CPU 配额限制可用算力，CPU 亲和性让 Rstest 计算 50% 时能看到 4 个可用 CPU。若检查失败，先解决环境问题。

```bash
set -euo pipefail
cpus=$(python3 -c 'import os; print(",".join(map(str,sorted(os.sched_getaffinity(0))[:4])))')
taskset -pc "$cpus" "$$"
cg="/sys/fs/cgroup$(awk -F: '$1 == "0" {print $3}' /proc/self/cgroup)"
cat "$cg"/{cpu.max,memory.max,memory.swap.max}
awk '$1 != 4 * $2 {exit 1}' "$cg/cpu.max"
test "$(cat "$cg/memory.max")" = 17179869184
test "$(cat "$cg/memory.swap.max")" = 0
node -e 'if (require("node:os").availableParallelism() !== 4) process.exit(1)'
export CI=true GITHUB_ACTIONS=true TURBO_TELEMETRY_DISABLED=1
export RAYON_NUM_THREADS=4 TOKIO_WORKER_THREADS=4 GOMAXPROCS=4
unset BUN_BIN NODE_COMPILE_CACHE PUPPETEER_EXECUTABLE_PATH
lab=$(mktemp -d)
echo "$lab"
git worktree add --detach "$lab/base" d670b5430a
git worktree add --detach "$lab/candidate" 72415cf3c3
```

#### 2. 同机测两次完整 job

按 [Linux 工作流](../../.github/workflows/integration-test-Linux.yml) 的五步顺序执行。先单独预热 pnpm、Turbo 和 Puppeteer，把同一份 Turbo 缓存复制给两个全新工作区。每组用自己的空 Playwright 目录，Adapter 的 pretest 会下载 Chromium。记录网络波动和 Turbo 命中数，命中条件不同就分开报告。不要同时跑其他验证器。

```bash
git worktree add --detach "$lab/warm" d670b5430a
(
  cd "$lab/warm"
  pnpm install --ignore-scripts --frozen-lockfile
  pnpm run prepare
  (cd tests/node_modules/puppeteer && npm run postinstall)
)
for variant in base candidate; do
  (
    cd "$lab/$variant"
    mkdir -p .turbo
    cp -a "$lab/warm/.turbo/cache" .turbo/
    export PLAYWRIGHT_BROWSERS_PATH="$lab/pw-$variant"
    TIMEFORMAT='%3R seconds'
    time {
      time pnpm install --ignore-scripts --frozen-lockfile
      time pnpm run prepare
      time (cd tests/node_modules/puppeteer && npm run postinstall)
      time pnpm run test:framework
      time (cd tests && pnpm run test:rstest-adapter)
    }
  ) 2>&1 | tee "$lab/$variant.log"
done
```

逐项核对退出码、85 个 Framework 文件、448 条通过和 Adapter 3 条通过。任一步报错先留存日志，总耗时只取完整成功的运行。上面的 `set -e` 会在失败时终止 shell，重新进入受限环境后将 `lab` 指向打印的目录即可检查日志。

#### 3. 单独跑 Gate 7

```bash
cd "$lab/candidate"
status=0
node scripts/behavior-verifier/verify-concurrency.mjs --workers 4 --rounds 3 2>&1 | tee "$lab/gate.log" || status=$?
report_dir=$(awk '/^Gate 7: / {print $3; exit}' "$lab/gate.log")
test -n "$report_dir"
cp -a "$report_dir" "$lab/gate-report"
cat "$cg/memory.events"
test "$status" -eq 0
```

三轮必须全部通过、无跳过、无重试、清单一致。失败时从控制台首行找到临时目录，保留 `report.json` 和每轮日志。检查失败名称、实际服务地址、文件执行顺序和内存事件。Gate 7 的 RSS 是进程树采样，可能重复计算共享页。它不施加资源限制，也不覆盖 Adapter。三轮通过仅说明本次没有复现。

### 本机证据和排查线索

两组均为全新副本，Turbo 30/30 命中，Puppeteer 热缓存，Playwright 冷缓存，未额外启用 Node 编译缓存。单位为秒。

| 版本 | install | prepare | Puppeteer | Framework | Adapter | 五步合计 | Framework 峰值 RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| main d670b5430a | 10.26 | 4.10 | 0.17 | 572.99 | 24.05 | 611.57 | 7.61 GiB |
| 实验 72415cf3c3 | 10.78 | 4.00 | 0.21 | 360.55 | 27.18 | 402.72（失败） | 8.56 GiB |

**Linux 优先复现**。实验组 Framework 为 447/448，零跳过。开发模式 streaming RSC 路由在 [index.test.ts 第 98 行](../../tests/integration/rsc-ssr-routes/tests/index.test.ts#L98) 导航到 `/user`，等待 `networkidle0` 超过 30 秒。行为 ID 为 `rsc/ssr-route-home-loader-navigation`。先留存全量并行失败证据，再比较单文件和并行时的未完成请求、页面内容、服务日志与资源压力。尚无法确认是页面行为、网络空闲条件还是资源争用。保持首屏服务端值、hydration 和深链返回后客户端 loader 的断言。修改前按仓库规范预检，修改后做精确 ID 验证和全量 Gate 7。

本地计时脚本在 Framework 失败后继续单独跑了 Adapter，两组 Adapter 都是 3/3。402.72 秒只代表失败轮的累计耗时，不能作为稳定成绩。修复后的三轮全量 Gate 7 留给 Linux。

- macOS 27.3.1 arm64，Apple M5 Pro，18 核、48 GiB，Node 22.22.3、pnpm 10.13.1、Rstest 0.12.3、Puppeteer 24.43.1。通过 Node 预加载覆盖可见资源，约每 25 ms 采样进程树并暂停超预算进程，RSS 超过 16 GiB 则终止。这个近似限速只用于本机对照。Linux 以 cgroup 实测为准。
- 初测额外开启 `NODE_COMPILE_CACHE`，Framework 三轮为 329.94、336.83、337.95 秒，通过 448、446、448 条。第二轮 MF 服务由 58336 改到 58337，页面仍访问旧端口。Hono BFF 生产模式等响应超时 30 秒。该组 Gate 7 失败。
- 多个验证器都可能使用 worker 1，曾出现 15585 被占后服务使用 15586。当前 `tests/utils/modernTestUtils.js` 让进程持有一个 loopback 套接字，独占一组候选端口。8 个同编号进程使用相同随机起点，1,016 次申请无重复，避开预占端口。外部程序仍可能在探测和服务绑定之间抢占端口。
- 初测 Routes 约 170 秒、SSR resource-stages 约 86 秒、RSC SSR App 约 76 秒，文件时间有重叠，不能直接相加。先查 Linux 的长耗时文件和重复构建。此前缩短 optional-dynamic-segment、pathless-layout-scope 等待导致 Gate 6 报 Invalid InterceptionId，已撤回。不要删除断言、放宽行为契约或开启重试换成绩。

### 行为验证记录

本轮以下 17 个 ID 均取得 VERIFIED。端口保护调整后，重跑了曾因端口切换失败的 CSR 和曾报变异未加载的 SSR 两个语言切换场景。其余结果来自调整前。验证器通过不代表所有变异都被检出。测试治理、改动文件 lint、格式和 diff 检查通过。

在已安装依赖并执行 prepare 的可编辑分支根目录按需复验受影响的 ID。先查绑定，变更行为契约需维护者确认。不要和性能测量同时运行。

```bash
node scripts/behavior-verifier/preflight.mjs --list --format md
for id in \
  bff/client-response-interceptor router/app-and-managed-entry-coexist \
  mcp-apps/component-page-route deploy/node-static-cache-control deploy/node-ssr-bff \
  i18n/csr-language-switch i18n/csr-locale-path-redirect \
  i18n/mf-app-provider i18n/mf-component-provider i18n/mf-custom-entry \
  i18n/mf-remote-app i18n/mf-remote-component \
  i18n/routes-csr-localized-routes-and-switch i18n/routes-csr-locale-path-redirect \
  i18n/routes-csr-sdk-translations i18n/routes-ssr-locale-path-redirect \
  i18n/routes-ssr-translated-routes-and-switch
do
  node scripts/behavior-verifier/preflight.mjs --behavior "$id" &&
    node scripts/behavior-verifier/verify.mjs --behavior "$id" --concurrency 2 --format text || break
done
pnpm check-test-governance
git diff --check
```
