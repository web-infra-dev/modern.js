# Framework E2E 提速实验交接

2026-12-30 · 分支 `perf/e2e-concurrency` · 基准 `d670b5430a` · 实验代码 `72415cf3c3`

目标是让 PR 尽早发现回归。先确保全量并行稳定，再看 Linux 单个 job 的五步执行时间能否压到 **300 秒**。排队、检出、缓存下载和额外的稳定性验证不计入五步。当前没有修改 CI 触发条件，也没有决定是否让 main 重跑。

## 三阶段进度

| 阶段 | 已完成 | 待完成 |
| --- | --- | --- |
| 1. 独立 Gate 7 | `f591cdd4d5` 新增 [独立 CLI](README.md#独立验证-framework-并发稳定性gate-7)。每轮新进程、全量 Framework、关闭 retry，核对用例清单并保存日志。临时对照覆盖失败、跳过、重试和跨轮清单变化。单行为验证不触发它 | Linux 上核对实际 workers 和三轮报告 |
| 2. 并行稳定性 | `tests/rstest.config.mts` 从 50% 和 1 次重试改成 4 workers 和 0 次重试。修复端口分配，MF 改用公共工具，BFF 两次访问分别开页面 | 在 4 核、16 GiB 下验证三轮。BFF 超时根因尚未证实 |
| 3. 合并与提速 | app-csr、routes-csr、routes-ssr 各自共享一个开发服务。deploy 两个 Node 场景共享产物，独立启动。Routes 独立入口等 load 和可见内容。保留独立用例和断言 | Linux 同机对照，按耗时热点继续优化，5 分钟尚未达成 |

实验开始后远端 main 又合入 `971ffff274`（#8809），新增开发服务锁和 `tests/integration/dev-server/tests/lock.test.ts`。先在干净副本复现下文固定版本。要评估最新 main 时，在独立分支把实验提交 rebase 到新基准，重新测两边并核对新增用例。不要沿用旧计数或直接跨系统比较。

## Linux 接手步骤

在完整 Git 仓库根目录用 Bash 运行。准备 Node 22.x、pnpm 10.13.1、Python 3、util-linux、procps、Chromium 系统依赖。以下命令假定 Linux 使用 cgroup v2 且 systemd 用户会话可设置 CPU、内存和 swap 上限。没有权限时可改用独占的 4 vCPU、16 GiB Linux runner，在相同资源上执行两组。不要在共享主机上只靠设置 workers 模拟 CPU 配额。

### 1. 固定资源与版本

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

### 2. 同机测两次完整 job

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

### 3. 单独跑 Gate 7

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

## 本机证据和排查线索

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

## 行为验证记录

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
