# PR 审核分级

在仓库根目录使用本仓库的 Node.js 环境和依赖运行。工具从本地 Git 对象读取两个版本，静态计算一个审核标签、分数和证据。命令只输出到终端，无需执行 PR 代码、构建项目、访问网络或写入 GitHub。

## 用法

```sh
node scripts/pr-triage/cli.mjs --commit 96ac6d108f --json
node scripts/pr-triage/cli.mjs --base 96ac6d108f --head HEAD --markdown
node scripts/pr-triage/cli.mjs --commit 4207c9e2cf --author 'renovate[bot]'
node scripts/pr-triage/cli.mjs --help
```

- `--commit <rev>` 比较第一父提交与指定提交，两者都须在本地存在。
- `--base <rev> [--head <rev>]` 直接比较两个端点，终点默认为 `HEAD`。两种模式互斥，均将重命名作为删除和新增处理。
- `--author <login>` 指定 PR 作者。登录名 `renovate`、`renovate[bot]` 及带 `app/` 前缀的形式均匹配，忽略大小写。省略时检查目标提交的作者姓名和邮箱是否包含 `renovate`。
- `--rules <path>` 从指定路径加载完整的 JSON 配置，默认读取脚本目录中的 `rules.json`。
- 默认输出 JSON。显式指定格式时，`--json` 与 `--markdown` 二选一。后者可预览所有档位的卡片，包括静音结果。
- 帮助和成功分析的退出码为 0，包括触发警报的情况。参数或分析出错时写入标准错误，退出码为 1。

## 分档与发卡

| 标签                 | 分段   | 准入规则                                                         | 发卡条件         |
| -------------------- | ------ | ---------------------------------------------------------------- | ---------------- |
| `review: deep`       | 70–100 | Renovate、工程控制文件、包入口或脚本等清单契约变动，或任一硬警报 | 有警报           |
| `review: low-effort` | 0–25   | 满足一条低精力规则，且没有 deep 条件或警报                       | 总是发卡         |
| `review: standard`   | 26–65  | 其余改动，包括普通人工依赖升级、删测试或删断言                   | 有退场锁残留警报 |

先定档，再在该档内计分。三档基础分从低到高为 5、30、70。每个改动文件加 1 分，增删行合计每 25 行向上取整加 1 分，两项各封顶 10 分。不同警报代码各加 5 分，最多加到该档上限。卡片含一行标题和一至两行证据，另有一行隐藏的评论定位标记。

控制文件包括工作流、Renovate 配置、发布配置、根工程配置、`scripts/` 下的非 Markdown 文件和包内 `compiled/` 产物。集成目录清单仅删除条目时有下述退场例外。根 `package.json` 允许仅调整既有 `devDependencies` 的常规版本范围。对非私有的非根工作区，任一端的 `exports`、`main`、`module`、`types`、`bin`、`files` 或 `scripts` 发生契约变化均进 deep。

### 低精力规则

- **纯测试或独立示例**覆盖 `tests/`、`examples/`、`benchmark/` 和包内测试区域。删除测试文件数、删除既有断言行数和新增跳过标记数均须为零。测试文件按 `.test`、`.spec` 或 `__tests__/` 中的 JS/TS 文件识别。对两端零上下文 diff，Babel 按 `expect()` 调用起始行计数，同一行只计一次。新增断言不能抵消删除。新增 `.skip`、`.only`、`.todo` 均进入常规档。测试可以调用现有共享 helper，改动 `tests/utils/**` 会退出低精力档。嵌套的非私有工作区还要排除其生产文件。
- **干净退场**沿用纯测试的三个零条件。集成目录清单可以只删条目并保持其余条目的顺序，锁文件可以精确删除退场目录及子目录的 importer。例如只删 fixture 和对应清单条目、锁里也没有残留，可以进低精力档。若同时删除一个空测试文件，仍进常规档。
- **单叶包小修**只允许一个发布包的一个非测试 `src/` JS/TS 文件，源码增删合计最多 40 行。依赖图须完整，两端均不能有其他可达发布包。即使零下游，也排除五个主入口 `packages/solutions/app-tools`、`packages/runtime/plugin-runtime`、`packages/server/server`、`packages/server/prod-server`、`packages/toolkit/create`。可带一个同包测试和一个本包 patch changeset。修改既有 changeset 须保留原发布声明。配套测试须引用该源码或清单直接指向它的公开入口，有新增断言且无新增跳过标记。源码和配套测试均检查新增类型逃逸及危险调用。
- **文档文案或展示代码**限于 `packages/document/docs/` 下的 Markdown 或 MDX。按前后全文定位改动行，区分普通代码围栏、行内代码与可执行围栏、组件、表达式、ESM、frontmatter。**非执行说明文案**适用于该目录外的 `.md`，changeset 须保持发布声明一致。
- **机械锁去重**限于仅改锁文件。去掉重复的 package 或 snapshot 块、保留一份相同记录，须能逐字节重建新文件。退场 importer 的清理也要求能从旧锁文件精确重建新文件。
- 生成器模板、技能目录及 `AGENTS.md`、`CLAUDE.md` 均排除在低精力规则之外。

### 警报

| 代码                  | 触发条件与证据                                                                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `broken-script`       | 硬警报。目标版本的工作流、包清单或仓库脚本仍按包名或目录调用已删除的脚本，记录调用方文件和行号。                                                     |
| `lock-drift`          | 硬警报。清单调整的依赖均为非核心包，同时改变了其他 importer 或核心包的解析记录，比较时忽略同版本的 peer 后缀。核心包名单含两端源码声明的预打包依赖。 |
| `implicit-dependency` | 硬警报。非私有工作区的清单运行依赖未改，importer 里的运行依赖解析版本却有增删或变化，记录目录、依赖名、两端版本与锁文件行号。                        |
| `retired-importer`    | 锁文件仍列有退场目录或其子目录，即使 PR 未改锁也检查。只有此警报且无 deep 条件时，定为 standard 并发卡。                                             |

## JSON 字段

| 字段                             | 含义                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `base`、`head`                   | 比较两端的完整提交 ID                                                                                            |
| `authorSource`、`renovate`       | 作者来源为 `commit` 或 `override`，以及是否识别为 Renovate                                                       |
| `tier`、`label`、`shouldComment` | 档位、唯一的完整标签，以及接入方是否应发卡                                                                       |
| `score`、`scoreBreakdown`        | 总分和已计入封顶的基础分、文件数、增删行数、警报加分，明细相加即总分                                             |
| `rule`、`alerts`                 | 命中规则的英文 `id`、展示用 `title` 和证据，以及含 `code`、`severity` 和证据的警报数组                           |
| `controls`、`contracts`          | 命中的控制文件路径，以及发生契约变化的清单路径和字段                                                             |
| `reachablePackages`              | 按目录排序的发布包及其最短依赖链                                                                                 |
| `added`、`removed`、`files`      | 总增删行数和逐文件记录。每项含 `path`、`status`（A、D 或 M）、`added`、`removed`、`binary`，二进制文件的行数为 0 |

依赖图从两端所属发布包的改动文件起步，排除测试区域和 Markdown 文档。沿 `dependencies`、`peerDependencies`、`optionalDependencies` 从被依赖包走向消费者。私有工作区和测试应用可以中转，结果只列出 `packages/` 下具名且非私有的工作区。两端各自从起点包名做多源广度优先遍历，按 `dir` 去重，路径等长时优先取 head。起点自身的 `path` 只有一个包名。没有起点时返回 `[]`。例如 #8751 的 `reachablePackages` 包含以下记录。

```json
{
  "name": "@modern-js/app-tools",
  "dir": "packages/solutions/app-tools",
  "path": ["@modern-js/i18n-utils", "@modern-js/app-tools"]
}
```

## 编辑规则

`rules.json` 集中定义档位和标签、计分参数、路径分类、包清单契约、检测参数、警报、分档规则和卡片文案。工作流直接读取同一文件中的标签元数据和评论标记。`analyze(options)` 和 `render(result, options)` 均接受 `rules` 配置对象或 `rulesPath` 路径。渲染序列化的分析结果时须提供分析时使用的配置。

`rules` 数组中的五个内置检测器按配置顺序检查锁去重、测试与退场、MDX 文案、普通 Markdown 和叶包小修。每项的 `enabled` 控制是否启用。`params` 保存检测阈值，子结果继承内置检测器的证据模板和发卡覆盖值，可在子结果中覆盖。状态规则提供未命中低精力规则、解析失败及硬触发条件的文案。

可向数组加入下列声明式规则。每项提供唯一的英文短横线 `id`、`enabled`、`type`、`tier`、`title` 和 `facts`。可用 `alert` 的 `code` 和 `severity` 发出结构化警报，用 `comment` 布尔值覆盖档位的发卡策略。硬警报要求 deep，软警报至少要求 standard。只有最终档位的候选规则和所有已发出的警报可覆盖发卡条件。多个覆盖值同时生效时，任一显式 `true` 即发卡，只有显式 `false` 时静音。

| type     | 条件                                                                                                         | 可用证据                                         |
| -------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| path     | `files`、`exclude` 路径 glob，可限定 `statuses`，用 `match` 选择 any 或 all                                  | files、file、count                               |
| diff     | 在路径范围内用 `addedRegex`、`removedRegex` 检查新增或删除的行                                               | file、line、location、match、files、count        |
| manifest | 在路径范围内检查清单顶层 `fields` 或依赖名 `dependencies`，可限定 `publishedOnly`                            | file、files、fields、deps、count                 |
| stats    | 按 `minFiles`、`maxFiles`、`minLines`、`maxLines`、`minAdded`、`minRemoved`、`minReachablePackages` 检查规模 | PR 级变量                                        |
| ast      | 在路径范围内检查 JS/TS 改动行上的 `calls`、`imports`、`commentsRegex` 或 Babel `nodeTypes`                   | file、line、location、symbol、side、files、count |

`path` 的 all 要求每个改动文件都通过状态、包含及排除条件。清单规则同时指定字段和依赖时，两者须在同一清单命中。diff 检查两端的改动行。AST 的 `direction` 默认为 `added`，按文件和符号比较两端全文的出现次数，仅从改动行中报告净新增项。`removed` 报告净删除，`both` 保留两端全部命中。`side` 标识证据来自 head 或 base。清单规则必须至少指定 fields 或 dependencies，exports 字段的键序变化也算改动。publishedOnly 要求至少一端是 publishedDirs 内具名、非私有的工作区。

默认配置已启用以下 `workflow-review` 规则。修改 `.github/workflows/**` 会触发硬警报 `workflow-edit` 并发卡。

在同一档位内，内置警报（`static-alert`）优先，其次是按配置顺序命中的声明式规则，然后是 Renovate、控制文件和清单契约等状态规则，最后是内置低精力规则和默认回退规则。

```json
{
  "id": "workflow-review",
  "enabled": true,
  "type": "path",
  "files": [".github/workflows/**"],
  "match": "any",
  "tier": "deep",
  "alert": { "code": "workflow-edit", "severity": "hard" },
  "comment": true,
  "title": "工作流有改动",
  "facts": ["涉及 {few:files}。"]
}
```

路径按 Node.js 22 的 `path.posix.matchesGlob` 匹配，使用仓库相对路径。通配符也覆盖以点开头的文件和目录，例如 `.github/`。模板支持 `{var}`、单个代码值 `{code:var}` 和截断列表 `{few:var}`。可在 `facts` 中使用 `{"when":"firstFile","text":"其中一处：{code:firstFile}。"}` 按证据是否存在选择文案。同一条证据需要拼接多个条件片段时，可将多个字符串或条件对象写成一组数组，渲染时按顺序连接。所有规则和警报均可引用 `fileCount`、`added`、`removed`、`totalLines`、`firstFile`、`reachablePackages`（可达发布包数量）。加载配置时会校验键名、类型、枚举、规则 ID 及允许的变量。

命令调用扫描将 `paths.commandRoots` 作为字面路径传给 Git。填写仓库相对目录或文件（例如 `.github/workflows`），不得使用通配符。其余 glob 也不接受花括号选项内的 `**`。选择器列表（例如 `files` 和 `calls`）须非空。自定义警报码全局唯一，内置警报码保留。

卡片先展示胜出规则的标题和证据，再按硬警报、软警报的顺序补充证据，并略过胜出规则自己的重复警报。`static-alert` 使用首个警报的标题，证据同样优先展示硬警报。最后按 `card.maxFacts` 截取，两项卡片数量限制均须大于零。占位符之间须用文字、空格或标点隔开，即使跳过可选片段也须保留分隔。

工作流使用标签名和评论标记识别已有标签与机器人评论。修改现有值时需同步迁移旧标签和评论，以免留下旧标签或重复发卡。工作流创建缺失的标签，对已存在标签返回的 422 会跳过处理。修改现有标签的 `color` 或 `description` 时，还需在 GitHub 单独更新该标签。

## 文件与验证

| 文件                                      | 职责                                         |
| ----------------------------------------- | -------------------------------------------- |
| `rules.json`                              | 规则、阈值、标签和卡片模板                   |
| `rules.mjs`                               | 配置加载、校验和路径匹配                     |
| `primitives.mjs`                          | 执行五类声明式规则并收集证据                 |
| `cli.mjs`、`analyze.mjs`、`card.mjs`      | 解析参数、判定分档与评分、渲染 Markdown 卡片 |
| `git.mjs`、`graph.mjs`                    | 读取提交树和 diff，遍历工作区反向依赖图      |
| `manifests.mjs`、`lock.mjs`、`source.mjs` | 检查清单与脚本调用、锁文件、源码与文档       |
| `backtest.mjs`                            | 固定历史窗口回测                             |
| `rstest.config.mts`、`triage.test.mjs`    | Rstest 配置与测试                            |
| `README.md`                               | 使用说明与规则                               |

```sh
pnpm exec rs fmt --check scripts/pr-triage
pnpm exec rs lint scripts/pr-triage
pnpm exec rstest run --config scripts/pr-triage/rstest.config.mts
node scripts/pr-triage/backtest.mjs
node scripts/pr-triage/backtest.mjs --500
pnpm check-test-governance
```

回测和历史用例需要本地已有对应 Git 对象。回测固定终点为 `96ac6d108f53801fe8a9bb9b6ae3b4496f3b43b2`（#9317），沿第一父链取样。默认窗口从 `c1ca2689a9` 起，剔除 13 条发版，检查 200 条开发 PR。`--500` 从 `29c6b2b559`（#8459）起，剔除 35 条发版，检查 500 条开发 PR。两个窗口都打印三档分布、发卡比例与低精力清单，并校验历史锚点与 4 条回滚原件。同时逐窗校验历史结果摘要，覆盖每个提交的档位、分数、发卡决定和完整卡片文本。数量或断言不符时以非零状态退出。

实现按本仓库的 pnpm 工作区多行列表和 pnpm 9 锁文件格式解析。脚本调用只识别字面量命令。MDX 按行上下文检查，Babel 解析源码时禁用项目配置，候选源码无法解析时退出低精力档。
