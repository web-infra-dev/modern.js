---
name: migrate-e2e-behavior
description: 引导维护者将仓库既有 tests/integration E2E 测试改造为带行为表、绑定配置与 5 门禁形式化验证的行为测试。仅在用户显式调用 /migrate-e2e-behavior 或明确要求按该流程改造既有 E2E 测试时使用，不得在常规开发、普通单测或日常排查中自动触发。
disable-model-invocation: true
user-invocable: true
metadata:
  internal: true
---

# migrate-e2e-behavior

面向 Modern.js 仓库维护者，将现有 `tests/integration/*` E2E 测试改造为可由 `scripts/behavior-verifier` 做 5 门禁形式化验证的行为测试。

## 执行流程

1. **选定目标（卡点 1：集成普查）**
   若用户尚未指定目录或测试文件，先运行：
   ```bash
   node scripts/behavior-verifier/preflight.mjs --scan-integration --format text
   ```
   优先从尚未绑定的 `ready` 或 `supportedEdge` 目录中选定目标，避免盲选 `redlineE2eFix` 中的多应用联动目录。

2. **通读测试与对应源码**
   阅读目标 `tests/integration/<dir>` 下的测试文件、应用配置与 fixture，同时阅读对应 `packages/*` 中的实现代码，搞清该能力面向用户的完整契约（配置项、约定式文件、构建产物、HTTP 响应或真实页面表现）。

3. **提炼四列行为表**
   按单个集成目录或用户指定的测试文件，一次性梳理该范围的全部候选行为，输出四列表格：
   - **要验证的行为**：用户在什么条件下使用哪项能力，标题应能独立识别该行为。
   - **必须做到的（该干什么）**：用户应在最终产物、HTTP 响应或真实页面中观察到的结果。
   - **绝不能出现的（不能干什么）**：即使正向断言通过，也意味着行为失效的可观察错误（例如定向注入生效，但未选中的入口也被注入）。
   - **适用形态**：该承诺在哪种渲染方式、构建或服务阶段成立。

   **防跑偏要求**：必须从用户可见契约反推四列表，不得把老测试已有的弱断言或内部实现细节直接翻译进表格，务必补齐「绝不能出现的」反向约束。

4. **人工确认（硬停顿）**
   将候选四列表展示给用户并**停下等待确认**。在用户明确确认前，不得修改 `tests/behaviors/behaviors.md`、`tests/behaviors/bindings.json` 或 `tests/integration/*`。用户确认（或删改）定稿后，将行为行追加到 `tests/behaviors/behaviors.md`。

5. **逐条编写绑定并过 Gate 0（卡点 2：契约与预检）**
   对已确认的行为**逐条推进**，一次只聚焦一条行为直到验证通过，避免多条并行改坏后难以归因。编写 `tests/behaviors/bindings.json` 前，先运行：
   ```bash
   node scripts/behavior-verifier/verify.mjs --help
   ```
   以 `--help` 输出为唯一契约来源，为当前行为补充绑定（键名与 `behaviors.md` 行为标题逐字一致），随后立即运行 Gate 0 预检：
   ```bash
   node scripts/behavior-verifier/preflight.mjs --behavior "<行为标题>" --format text
   ```
   Gate 0 通过后再进入完整验证。

6. **阅读验证规范并完成形式化验证闭环（卡点 3：5 门禁验证）**
   先阅读 [scripts/behavior-verifier/README.md](../../../scripts/behavior-verifier/README.md)，再运行完整形式化验证：
   ```bash
   node scripts/behavior-verifier/verify.mjs --behavior "<行为标题>" --format text
   ```
   浏览器用例或机器资源紧张时可追加 `--concurrency 1`。
   - **过关标准**：Gate 1–5 全部通过（静态规则无红线、ON 通过、OFF 可构建且失败、至少杀死 1 个已执行的变异、矩阵变体通过），不得以单跑 `rstest` 通过代替。
   - **失败分诊与修复**：严格按 `scripts/behavior-verifier/README.md` 从回执中首个失败门禁入手，区分该修正 `bindings.json`（如细粒度开关、负向测试最小 `safety` 例外）还是改造 `tests/integration/<dir>` 测试代码（消除静态红线、补齐触发路径、补强用户可见断言）。修复后重跑直至全绿，再推进下一条行为。

## 止损红线

- 遵守仓内测试治理规范，复用原有集成目录，不新建顶层 `tests/integration/*` 目录。
- **禁止修改 `packages/*`**，也**禁止顺手修改 `scripts/behavior-verifier/*` 引擎代码**来迁就测试。
- 若遇到跨应用联动等红线目录，或怀疑存在验证器引擎缺陷，立即停止并向用户汇报具体证据，等待决策。
- 不为了追求 100% 变异杀死率而锁定不影响用户可见结果的内部实现细节。

## 收尾检查

1. 全部目标行为通过 `verify.mjs` 后，对改动文件运行 `pnpm exec rs check <改动路径>`。
2. 若改动了 `tests/` 下文件，运行 `pnpm check-test-governance` 核对测试治理规则。
3. 汇总新增行为、绑定变更、测试改动与各条验证回执摘要。**默认不自动执行 `git commit`**。
