---
name: migrate-e2e-behavior
description: 帮助维护者改造仓库既有 tests/integration E2E 测试，让测试能发现用户可见行为的回归。仅在用户显式调用 /migrate-e2e-behavior 或明确要求按该流程改造既有 E2E 测试时使用，不得在常规开发、普通单测或日常排查中自动触发。
disable-model-invocation: true
user-invocable: true
metadata:
  internal: true
---

# migrate-e2e-behavior

先与维护者确认用户应该观察到什么，再用 `scripts/behavior-verifier` 检查现有 E2E 测试能否在该行为失效时报错。

## 执行流程

1. **选定目标**
   若用户尚未指定目录或测试文件，先运行：

   ```bash
   node scripts/behavior-verifier/preflight.mjs --scan-integration
   ```

   优先从尚未绑定的 `ready` 或 `supportedEdge` 目录中选定目标，避免盲选 `redlineE2eFix` 中的多应用联动目录。

2. **通读测试、提交历史与对应源码**
   阅读目标 `tests/integration/<dir>` 下的测试文件、应用配置与 fixture，同时阅读对应 `packages/*` 中的实现代码，搞清该能力面向用户的完整契约（配置项、约定式文件、构建产物、HTTP 响应或真实页面表现）。

   并查阅目标测试文件与关键配置的 git 提交历史（例如 `git log --no-merges --oneline -- tests/integration/<dir>/tests`，必要时再对关键 `feat`/`fix` 提交执行 `git show`），忽略发版、依赖升级、格式化与测试框架迁移等维护提交，借此还原既有测试原本要防住的功能与回归边界。历史提交仅作意图线索，最终是否仍属于当前契约须以现行源码为准，且仅用于内部研判，无需在展示给用户的四列表旁附带提交记录。

3. **提炼四列行为表**
   按单个集成目录或用户指定的测试文件，一次性梳理该范围的全部候选行为，输出四列表格：
   - **要验证的行为**：用户在什么条件下使用哪项能力，标题应能独立识别该行为。
   - **必须做到的（该干什么）**：用户应在最终产物、HTTP 响应或真实页面中观察到的结果。
   - **绝不能出现的（不能干什么）**：即使正向断言通过，也意味着行为失效的可观察错误（例如定向注入生效，但未选中的入口也被注入）。
   - **适用形态**：该承诺在哪种渲染方式、构建或服务阶段成立。

   **防跑偏要求**：必须从用户可见契约反推四列表，不得把老测试已有的弱断言或内部实现细节直接翻译进表格，务必补齐「绝不能出现的」反向约束。

4. **等待人工确认**
   将候选四列表展示给用户并**停下等待确认**。在用户明确确认前，不得修改 `tests/behaviors/` 或 `tests/integration/` 下的文件。

   确认后，按[行为验证清单规范](../../../tests/behaviors/README.md)为每条行为确定 ID。ID 是 `<能力域>/<行为名>`，相对于 `tests/behaviors/`，不含扩展名。按框架能力归类，迁移测试宿主时保持 ID 稳定。

   每条行为独立维护同目录、同名的契约和绑定。例如 `builder/clean-dist-path` 对应以下两个文件：

   - `tests/behaviors/builder/clean-dist-path.md` 记录行为契约。
   - `tests/behaviors/builder/clean-dist-path.json` 记录测试绑定。

   不向共享清单追加记录。不同迁移任务可并行处理不同 ID。

5. **逐条编写并预检绑定**
   同一任务内逐条处理已确认的行为。先在 `tests/behaviors/<能力域>/<行为名>.md` 写入当前契约。若已有契约且仅迁移测试宿主，保留原契约。编写绑定前先运行：

   ```bash
   node scripts/behavior-verifier/verify.mjs --help
   ```

   按 `--help` 给出的绑定格式，在 `tests/behaviors/<能力域>/<行为名>.json` 中直接写入单个绑定对象，不以标题为键。预检和完整验证都传入完整 ID，避免用简称匹配到其他行为：

   ```bash
   node scripts/behavior-verifier/preflight.mjs --behavior "<能力域>/<行为名>"
   ```

   预检通过后再运行完整验证。

6. **验证当前行为**
   先阅读[验证器使用与排查指南](../../../scripts/behavior-verifier/README.md)，再运行：

   ```bash
   node scripts/behavior-verifier/verify.mjs --behavior "<能力域>/<行为名>"
   ```

   浏览器用例或机器资源紧张时可追加 `--concurrency 1`。

   启用目标能力时测试应通过。只关闭该能力时，应用应仍能构建，但行为断言应失败。默认还须检出至少一个实际执行到的框架变异。对于由第三方生成的样式，可在契约审查时明确选择指南中的 `styleMutation`：保持能力开启，改变一个样式词，只有指定的浏览器断言失败才算检出。两种方式都须通过其余门禁。

   若验证失败，从回执中的第一处失败入手，按指南修正绑定或测试并重跑。**只有 `verify.mjs` 完整通过才能处理下一条行为**，不能用单跑 `rstest` 通过代替。

## 止损红线

- 遵守仓内测试治理规范，复用原有集成目录，不新建顶层 `tests/integration/*` 目录。
- **禁止修改 `packages/*`**，也**禁止顺手修改 `scripts/behavior-verifier/*` 引擎代码**来迁就测试。
- 若遇到跨应用联动等红线目录，或怀疑存在验证器引擎缺陷，立即停止并向用户汇报具体证据，等待决策。
- 不为了追求 100% 变异杀死率而锁定不影响用户可见结果的内部实现细节。

## 收尾检查

1. 全部目标行为通过 `verify.mjs` 后，对改动文件运行 `pnpm exec rs check <改动路径>`。
2. 若改动了 `tests/` 下文件，运行 `pnpm check-test-governance` 核对测试治理规则。
3. 汇总新增行为、绑定变更、测试改动与各条验证回执摘要。**默认不自动执行 `git commit`**。
