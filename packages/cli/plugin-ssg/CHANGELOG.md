# @modern-js/plugin-ssg

## 3.20.0

### Patch Changes

- @modern-js/prod-server@3.20.0
- @modern-js/utils@3.20.0

## 3.19.0

### Patch Changes

- fc27b4a: fix(router): align react-router and react-router-dom at 7.18.8 so hooks and providers share the same routing context

  fix(router): 将 react-router 和 react-router-dom 统一到 7.18.8，让路由 Hook 与 Provider 共享同一个上下文

- Updated dependencies [0460313]
  - @modern-js/utils@3.19.0
  - @modern-js/prod-server@3.19.0

## 3.18.0

### Patch Changes

- 7f187c6: fix: provide @rspack/core in app-tools for builder plugins and align @swc/helpers with Rsbuild across packages

  fix: 在 app-tools 中为构建插件提供 @rspack/core，并将各包的 @swc/helpers 依赖范围与 Rsbuild 对齐

- Updated dependencies [7f187c6]
- Updated dependencies [3f36fb1]
  - @modern-js/prod-server@3.18.0
  - @modern-js/utils@3.18.0

## 3.17.0

### Patch Changes

- 2b3359b: refactor: keep a single implementation of two rules that were written more than once. String SSR and stream SSR now share one `serializeErrors`, and app-tools and the runtime CLI share the new `isStreamSSRConfig` helper from `@modern-js/utils`. Also remove two unreferenced copies of `formatPath` and `replaceWithAlias`

  refactor: 合并写了多份的两条规则。String SSR 与 Stream SSR 共用同一个 `serializeErrors`；app-tools 与 runtime 的 CLI 共用 `@modern-js/utils` 新增的 `isStreamSSRConfig`。同时删除没有任何引用的 `formatPath` 和 `replaceWithAlias` 副本

- Updated dependencies [626f9f8]
- Updated dependencies [2b3359b]
- Updated dependencies [2b3359b]
- Updated dependencies [2be0440]
  - @modern-js/utils@3.17.0
  - @modern-js/prod-server@3.17.0

## 3.16.1

### Patch Changes

- @modern-js/prod-server@3.16.1
- @modern-js/utils@3.16.1

## 3.16.0

### Patch Changes

- Updated dependencies [ee495ab]
- Updated dependencies [2d231e6]
- Updated dependencies [2d231e6]
- Updated dependencies [2d231e6]
  - @modern-js/utils@3.16.0
  - @modern-js/prod-server@3.16.0

## 3.15.0

### Patch Changes

- Updated dependencies [6b9a177]
  - @modern-js/prod-server@3.15.0
  - @modern-js/utils@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [6b8fe32]
  - @modern-js/utils@3.14.0
  - @modern-js/prod-server@3.14.0

## 3.13.0

### Patch Changes

- Updated dependencies [2d22b2c]
  - @modern-js/utils@3.13.0
  - @modern-js/prod-server@3.13.0

## 3.12.0

### Minor Changes

- d378801: feat: support a build-time `ssgParams` export alongside a conventional page's data loader to generate static paths from route parameters. Combine generated paths with explicit SSG route lists, giving explicit options precedence for duplicate URLs. Global SSG settings apply to every entry unless an entry map is provided.

  feat: 支持在约定式路由的数据加载文件中导出构建期 `ssgParams`，由路由参数生成静态路径。合并生成路径与显式 SSG 路径列表，重复 URL 使用显式配置。未提供入口映射时，全局 SSG 配置适用于所有入口。

### Patch Changes

- Updated dependencies [b35f295]
- Updated dependencies [67fc367]
- Updated dependencies [58fc58d]
- Updated dependencies [d378801]
  - @modern-js/utils@3.12.0
  - @modern-js/prod-server@3.12.0

## 3.11.3

### Patch Changes

- @modern-js/prod-server@3.11.3
- @modern-js/utils@3.11.3

## 3.11.2

### Patch Changes

- @modern-js/prod-server@3.11.2
- @modern-js/utils@3.11.2

## 3.11.1

### Patch Changes

- b11c3cd: fix: match prerendered SSG pages exactly and use available entry SSR or CSR fallbacks for other paths. Redirect trailing-slash SSG URLs to their canonical paths while preserving query strings. Skip non-2xx prerender responses with a warning instead of publishing error pages as successful HTML.

  fix: 精确匹配 SSG 预渲染页面，其他路径使用可用的入口 SSR 或 CSR 回退。将带尾部斜杠的 SSG URL 重定向到对应路径，并保留查询参数。跳过非 2xx 预渲染响应并输出警告，避免将错误页面作为成功的静态 HTML 发布。

- Updated dependencies [1391159]
  - @modern-js/prod-server@3.11.1
  - @modern-js/utils@3.11.1

## 3.11.0

### Patch Changes

- @modern-js/prod-server@3.11.0
- @modern-js/utils@3.11.0

## 3.10.4

### Patch Changes

- @modern-js/prod-server@3.10.4
- @modern-js/utils@3.10.4

## 3.10.3

### Patch Changes

- @modern-js/prod-server@3.10.3
- @modern-js/utils@3.10.3

## 3.10.2

### Patch Changes

- @modern-js/prod-server@3.10.2
- @modern-js/utils@3.10.2

## 3.10.1

### Patch Changes

- @modern-js/prod-server@3.10.1
- @modern-js/utils@3.10.1

## 3.10.0

### Patch Changes

- @modern-js/prod-server@3.10.0
- @modern-js/utils@3.10.0

## 3.9.3

### Patch Changes

- @modern-js/prod-server@3.9.3
- @modern-js/utils@3.9.3

## 3.9.2

### Patch Changes

- @modern-js/prod-server@3.9.2
- @modern-js/utils@3.9.2

## 3.9.1

### Patch Changes

- @modern-js/prod-server@3.9.1
- @modern-js/utils@3.9.1

## 3.9.0

### Patch Changes

- @modern-js/prod-server@3.9.0
- @modern-js/utils@3.9.0

## 3.8.3

### Patch Changes

- @modern-js/prod-server@3.8.3
- @modern-js/utils@3.8.3

## 3.8.2

### Patch Changes

- @modern-js/prod-server@3.8.2
- @modern-js/utils@3.8.2

## 3.8.1

### Patch Changes

- @modern-js/prod-server@3.8.1
- @modern-js/utils@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [b3a0709]
  - @modern-js/utils@3.8.0
  - @modern-js/prod-server@3.8.0

## 3.7.0

### Patch Changes

- @modern-js/prod-server@3.7.0
- @modern-js/utils@3.7.0

## 3.6.0

### Patch Changes

- @modern-js/prod-server@3.6.0
- @modern-js/utils@3.6.0

## 3.5.0

### Patch Changes

- @modern-js/prod-server@3.5.0
- @modern-js/utils@3.5.0

## 3.4.0

### Patch Changes

- @modern-js/prod-server@3.4.0
- @modern-js/utils@3.4.0

## 3.3.0

### Patch Changes

- @modern-js/prod-server@3.3.0
- @modern-js/utils@3.3.0

## 3.2.2

### Patch Changes

- @modern-js/prod-server@3.2.2
- @modern-js/utils@3.2.2

## 3.2.1

### Patch Changes

- Updated dependencies [2aa5253]
  - @modern-js/utils@3.2.1
  - @modern-js/prod-server@3.2.1

## 3.2.0

### Patch Changes

- @modern-js/prod-server@3.2.0
- @modern-js/utils@3.2.0

## 3.1.5

### Patch Changes

- @modern-js/prod-server@3.1.5
- @modern-js/utils@3.1.5

## 3.1.4

### Patch Changes

- @modern-js/prod-server@3.1.4
- @modern-js/utils@3.1.4

## 3.1.3

### Patch Changes

- @modern-js/prod-server@3.1.3
- @modern-js/utils@3.1.3

## 3.1.2

### Patch Changes

- @modern-js/prod-server@3.1.2
- @modern-js/utils@3.1.2

## 3.1.1

### Patch Changes

- @modern-js/prod-server@3.1.1
- @modern-js/utils@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [65a06b3]
- Updated dependencies [0fc8c26]
  - @modern-js/utils@3.1.0
  - @modern-js/prod-server@3.1.0

## 3.0.5

### Patch Changes

- @modern-js/prod-server@3.0.5
- @modern-js/utils@3.0.5

## 3.0.4

### Patch Changes

- @modern-js/prod-server@3.0.4
- @modern-js/utils@3.0.4

## 3.0.3

### Patch Changes

- @modern-js/prod-server@3.0.3
- @modern-js/utils@3.0.3

## 3.0.2

### Patch Changes

- @modern-js/prod-server@3.0.2
- @modern-js/utils@3.0.2

## 3.0.1

### Patch Changes

- @modern-js/prod-server@3.0.1
- @modern-js/utils@3.0.1

## 3.0.0

### Patch Changes

- @modern-js/prod-server@3.0.0
- @modern-js/utils@3.0.0

## 3.0.0-alpha.2

### Patch Changes

- @modern-js/prod-server@3.0.0-alpha.2
- @modern-js/utils@3.0.0-alpha.2

## 3.0.0-alpha.1

### Patch Changes

- @modern-js/prod-server@3.0.0-alpha.1
- @modern-js/utils@3.0.0-alpha.1

## 3.0.0-alpha.0

### Patch Changes

- @modern-js/prod-server@3.0.0-alpha.0
- @modern-js/utils@3.0.0-alpha.0

## 2.68.1

### Patch Changes

- @modern-js/prod-server@2.68.1
- @modern-js/utils@2.68.1

## 2.68.0

### Patch Changes

- Updated dependencies [992194b]
  - @modern-js/prod-server@2.68.0
  - @modern-js/utils@2.68.0

## 2.67.11

### Patch Changes

- @modern-js/prod-server@2.67.11
- @modern-js/utils@2.67.11

## 2.67.10

### Patch Changes

- @modern-js/prod-server@2.67.10
- @modern-js/utils@2.67.10

## 2.67.9

### Patch Changes

- @modern-js/prod-server@2.67.9
- @modern-js/utils@2.67.9

## 2.67.8

### Patch Changes

- 532bbcb: fix: 修复 SSG 报错时没有中断构建的问题
  fix: fix the issue that the build will not be interrupted when an error occurs in SSG
- Updated dependencies [532bbcb]
- Updated dependencies [23c8201]
  - @modern-js/prod-server@2.67.8
  - @modern-js/utils@2.67.8

## 2.67.7

### Patch Changes

- @modern-js/prod-server@2.67.7
- @modern-js/utils@2.67.7

## 2.67.6

### Patch Changes

- @modern-js/prod-server@2.67.6
- @modern-js/utils@2.67.6

## 2.67.5

### Patch Changes

- @modern-js/prod-server@2.67.5
- @modern-js/utils@2.67.5

## 2.67.4

### Patch Changes

- Updated dependencies [35e9786]
  - @modern-js/prod-server@2.67.4
  - @modern-js/utils@2.67.4

## 2.67.3

### Patch Changes

- @modern-js/prod-server@2.67.3
- @modern-js/utils@2.67.3

## 2.67.2

### Patch Changes

- @modern-js/prod-server@2.67.2
- @modern-js/utils@2.67.2

## 2.67.1

### Patch Changes

- 1d96265: feat(ssr): support streaming ssr to work with http2
  feat(ssr): 支持 streaming ssr 和 http2 协议一起工作
- Updated dependencies [1d96265]
  - @modern-js/prod-server@2.67.1
  - @modern-js/utils@2.67.1

## 2.67.0

### Patch Changes

- 759d92d: fix: ssg should concat buffer first, then stringify buffer
  fix: ssg 应该先拼接 buffer, 再将 buffer 处理成字符串
  - @modern-js/prod-server@2.67.0
  - @modern-js/utils@2.67.0

## 2.66.0

### Patch Changes

- @modern-js/prod-server@2.66.0
- @modern-js/utils@2.66.0

## 2.65.5

### Patch Changes

- @modern-js/prod-server@2.65.5
- @modern-js/utils@2.65.5

## 2.65.4

### Patch Changes

- Updated dependencies [0d47cb8]
  - @modern-js/utils@2.65.4
  - @modern-js/prod-server@2.65.4

## 2.65.3

### Patch Changes

- @modern-js/prod-server@2.65.3
- @modern-js/utils@2.65.3

## 2.65.2

### Patch Changes

- Updated dependencies [1f83d96]
  - @modern-js/utils@2.65.2
  - @modern-js/prod-server@2.65.2

## 2.65.1

### Patch Changes

- @modern-js/prod-server@2.65.1
- @modern-js/utils@2.65.1

## 2.65.0

### Patch Changes

- @modern-js/prod-server@2.65.0
- @modern-js/utils@2.65.0

## 2.64.3

### Patch Changes

- @modern-js/prod-server@2.64.3
- @modern-js/utils@2.64.3

## 2.64.2

### Patch Changes

- Updated dependencies [4ae943d]
- Updated dependencies [c73217b]
- Updated dependencies [02ca983]
  - @modern-js/prod-server@2.64.2
  - @modern-js/utils@2.64.2

## 2.64.1

### Patch Changes

- @modern-js/prod-server@2.64.1
- @modern-js/utils@2.64.1

## 2.64.0

### Patch Changes

- @modern-js/prod-server@2.64.0
- @modern-js/utils@2.64.0

## 2.63.7

### Patch Changes

- 86d2edc: fix(ssg): unable to render huge list of routes
  fix(ssg): 无法渲染大量路由列表
  - @modern-js/prod-server@2.63.7
  - @modern-js/utils@2.63.7

## 2.63.6

### Patch Changes

- @modern-js/prod-server@2.63.6
- @modern-js/utils@2.63.6

## 2.63.5

### Patch Changes

- @modern-js/prod-server@2.63.5
- @modern-js/utils@2.63.5

## 2.63.4

### Patch Changes

- @modern-js/prod-server@2.63.4
- @modern-js/utils@2.63.4

## 2.63.3

### Patch Changes

- @modern-js/prod-server@2.63.3
- @modern-js/utils@2.63.3

## 2.63.2

### Patch Changes

- Updated dependencies [5fc95f7]
- Updated dependencies [53e3ae0]
  - @modern-js/utils@2.63.2
  - @modern-js/prod-server@2.63.2

## 2.63.1

### Patch Changes

- @modern-js/prod-server@2.63.1
- @modern-js/utils@2.63.1

## 2.63.0

### Patch Changes

- @modern-js/prod-server@2.63.0
- @modern-js/utils@2.63.0

## 2.62.1

### Patch Changes

- @modern-js/prod-server@2.62.1
- @modern-js/utils@2.62.1

## 2.62.0

### Patch Changes

- @modern-js/prod-server@2.62.0
- @modern-js/utils@2.62.0

## 2.61.0

### Patch Changes

- Updated dependencies [45230e2]
  - @modern-js/utils@2.61.0
  - @modern-js/prod-server@2.61.0

## 2.60.6

### Patch Changes

- 0e612b7: feat: print ssg subprocess log

  feat: 输出 ssg 子进程日志

- Updated dependencies [e6daf22]
  - @modern-js/prod-server@2.60.6
  - @modern-js/utils@2.60.6

## 2.60.5

### Patch Changes

- @modern-js/prod-server@2.60.5
- @modern-js/utils@2.60.5

## 2.60.4

### Patch Changes

- 983e802: fix: remove ssg stdout listener, only stderr
  fix: 移除 ssg 的 stdout 监听，只保留 stderr
- c87813e: fix: upgrade react-router & log in debug mode only
  fix: 更新 react-router 到最新版 & 只在 debug 模式下打印日志
  - @modern-js/prod-server@2.60.4
  - @modern-js/utils@2.60.4

## 2.60.3

### Patch Changes

- Updated dependencies [303331c]
  - @modern-js/utils@2.60.3
  - @modern-js/prod-server@2.60.3

## 2.60.2

### Patch Changes

- Updated dependencies [8a709bc]
  - @modern-js/utils@2.60.2
  - @modern-js/prod-server@2.60.2

## 2.60.1

### Patch Changes

- @modern-js/prod-server@2.60.1
- @modern-js/utils@2.60.1

## 2.60.0

### Patch Changes

- Updated dependencies [28f0101]
  - @modern-js/prod-server@2.60.0
  - @modern-js/utils@2.60.0

## 2.59.0

### Patch Changes

- @modern-js/prod-server@2.59.0
- @modern-js/utils@2.59.0

## 2.58.3

### Patch Changes

- @modern-js/prod-server@2.58.3
- @modern-js/utils@2.58.3

## 2.58.2

### Patch Changes

- Updated dependencies [a1a9373]
  - @modern-js/utils@2.58.2
  - @modern-js/prod-server@2.58.2

## 2.58.1

### Patch Changes

- @modern-js/prod-server@2.58.1
- @modern-js/utils@2.58.1

## 2.58.0

### Patch Changes

- @modern-js/prod-server@2.58.0
- @modern-js/utils@2.58.0

## 2.57.1

### Patch Changes

- @modern-js/prod-server@2.57.1
- @modern-js/utils@2.57.1

## 2.57.0

### Patch Changes

- 2515b00: feat(ssr): support server.ssrByRouteIds
  feat(ssr): 支持 server.ssrByRouteIds
- a9807e5: feat(ssg): support ssg with bff.enableHandleWeb
  feat(ssg): 支持 ssg 和 bff.enableHandleWeb 一起使用
- Updated dependencies [2515b00]
- Updated dependencies [0e906a1]
- Updated dependencies [604ad3a]
  - @modern-js/utils@2.57.0
  - @modern-js/prod-server@2.57.0

## 2.56.2

### Patch Changes

- @modern-js/prod-server@2.56.2
- @modern-js/utils@2.56.2

## 2.56.1

### Patch Changes

- @modern-js/prod-server@2.56.1
- @modern-js/utils@2.56.1

## 2.56.0

### Patch Changes

- Updated dependencies [bedbbb3]
  - @modern-js/prod-server@2.56.0
  - @modern-js/utils@2.56.0

## 2.55.0

### Patch Changes

- 86a6333: fix: make sure that BFF run products of the dist when building with ssg
  fix: make sure that BFF run products of the dist when building with ssg
- Updated dependencies [35cddd7]
- Updated dependencies [bbcf55a]
  - @modern-js/prod-server@2.55.0
  - @modern-js/utils@2.55.0

## 2.54.6

### Patch Changes

- @modern-js/prod-server@2.54.6
- @modern-js/utils@2.54.6

## 2.54.5

### Patch Changes

- Updated dependencies [5525a23]
  - @modern-js/prod-server@2.54.5
  - @modern-js/utils@2.54.5

## 2.54.4

### Patch Changes

- @modern-js/prod-server@2.54.4
- @modern-js/utils@2.54.4

## 2.54.3

### Patch Changes

- Updated dependencies [b50d7ec]
- Updated dependencies [c5644c9]
  - @modern-js/prod-server@2.54.3
  - @modern-js/utils@2.54.3

## 2.54.2

### Patch Changes

- @modern-js/prod-server@2.54.2
- @modern-js/utils@2.54.2

## 2.54.1

### Patch Changes

- @modern-js/prod-server@2.54.1
- @modern-js/utils@2.54.1

## 2.54.0

### Minor Changes

- a8d8f0c: feat: support new server plugin & discard server plugin some hooks
  feat: 支持新 server plugin & 减少 server plugin 钩子

### Patch Changes

- Updated dependencies [15a090c]
- Updated dependencies [a8d8f0c]
- Updated dependencies [09798ac]
  - @modern-js/utils@2.54.0
  - @modern-js/prod-server@2.54.0

## 2.53.0

### Patch Changes

- @modern-js/prod-server@2.53.0
- @modern-js/utils@2.53.0

## 2.52.0

### Patch Changes

- @modern-js/prod-server@2.52.0
- @modern-js/utils@2.52.0

## 2.51.0

### Patch Changes

- c462b7e: fix(plugin-ssg): prod-server should be dependencies in ssg plugin
  fix(plugin-ssg): prod-server 应该是生产依赖在 ssg 插件里
  - @modern-js/prod-server@2.51.0
  - @modern-js/utils@2.51.0

## 2.50.0

### Patch Changes

- @modern-js/utils@2.50.0

## 2.49.4

### Patch Changes

- @modern-js/utils@2.49.4

## 2.49.3

### Patch Changes

- @modern-js/utils@2.49.3

## 2.49.2

### Patch Changes

- @modern-js/utils@2.49.2

## 2.49.1

### Patch Changes

- @modern-js/utils@2.49.1

## 2.49.0

### Minor Changes

- e8c8c5d: refactor: refactor server
  refactor: 重构 server

### Patch Changes

- Updated dependencies [e8c8c5d]
  - @modern-js/utils@2.49.0

## 2.48.6

### Patch Changes

- @modern-js/utils@2.48.6

## 2.48.5

### Patch Changes

- Updated dependencies [4ca9f4c]
  - @modern-js/utils@2.48.5

## 2.48.4

### Patch Changes

- Updated dependencies [7d2d433]
  - @modern-js/utils@2.48.4

## 2.48.3

### Patch Changes

- @modern-js/utils@2.48.3

## 2.48.2

### Patch Changes

- @modern-js/utils@2.48.2

## 2.48.1

### Patch Changes

- Updated dependencies [8942b90]
- Updated dependencies [ce426f7]
  - @modern-js/utils@2.48.1

## 2.48.0

### Patch Changes

- Updated dependencies [c323a23]
  - @modern-js/utils@2.48.0

## 2.47.1

### Patch Changes

- @modern-js/utils@2.47.1

## 2.47.0

### Patch Changes

- 9464c9c: chore: upgrade react-router and export all react-router APIs
  chore: 升级 react-router 相关依赖，并导出所有 react-router API
- Updated dependencies [a5386ab]
  - @modern-js/utils@2.47.0

## 2.46.1

### Patch Changes

- @modern-js/utils@2.46.1

## 2.46.0

### Patch Changes

- @modern-js/utils@2.46.0

## 2.45.0

### Patch Changes

- @modern-js/utils@2.45.0

## 2.44.0

### Patch Changes

- @modern-js/utils@2.44.0

## 2.43.0

### Patch Changes

- @modern-js/utils@2.43.0

## 2.42.2

### Patch Changes

- @modern-js/utils@2.42.2

## 2.42.1

### Patch Changes

- @modern-js/utils@2.42.1

## 2.42.0

### Patch Changes

- @modern-js/utils@2.42.0

## 2.41.0

### Patch Changes

- c4d396a: chore(swc): bump swc and helpers
  chore(swc): 升级 swc 以及 helpers
- Updated dependencies [c4d396a]
  - @modern-js/utils@2.41.0

## 2.40.0

### Minor Changes

- 95f15d2: chore: remove ajv schema verification of configuration
  chore: 移除 ajv 对项目配置的校验

### Patch Changes

- Updated dependencies [95f15d2]
  - @modern-js/utils@2.40.0

## 2.39.2

### Patch Changes

- @modern-js/utils@2.39.2

## 2.39.1

### Patch Changes

- f397649: chore: upgrade react-router and remix
  chore: 更新 react-router 和 remix
  - @modern-js/utils@2.39.1

## 2.39.0

### Patch Changes

- @modern-js/utils@2.39.0

## 2.38.0

### Patch Changes

- @modern-js/utils@2.38.0

## 2.37.2

### Patch Changes

- @modern-js/utils@2.37.2

## 2.37.1

### Patch Changes

- @modern-js/utils@2.37.1

## 2.37.0

### Patch Changes

- Updated dependencies [383b636]
- Updated dependencies [ce0a14e]
- Updated dependencies [708f248]
  - @modern-js/utils@2.37.0

## 2.36.0

### Patch Changes

- Updated dependencies [3473bee]
- Updated dependencies [b98f8aa]
- Updated dependencies [eb602d2]
  - @modern-js/utils@2.36.0

## 2.35.1

### Patch Changes

- Updated dependencies [ea3fe18]
- Updated dependencies [9dd3151]
- Updated dependencies [4980480]
- Updated dependencies [6a1d46e]
  - @modern-js/utils@2.35.1

## 2.35.0

### Patch Changes

- Updated dependencies [15b834f]
  - @modern-js/utils@2.35.0

## 2.34.0

### Patch Changes

- Updated dependencies [a77b82a]
- Updated dependencies [c8b448b]
  - @modern-js/utils@2.34.0

## 2.33.1

### Patch Changes

- @modern-js/utils@2.33.1

## 2.33.0

### Patch Changes

- Updated dependencies [fd82137]
- Updated dependencies [bc1f8da]
  - @modern-js/utils@2.33.0

## 2.32.1

### Patch Changes

- @modern-js/utils@2.32.1

## 2.32.0

### Patch Changes

- 6076166: fix: packaging errors found by publint

  fix: 修复 publint 检测到的 packaging 问题

- Updated dependencies [e5a3fb4]
- Updated dependencies [6076166]
- Updated dependencies [a030aff]
- Updated dependencies [3c91100]
- Updated dependencies [5255eba]
  - @modern-js/utils@2.32.0

## 2.31.2

### Patch Changes

- Updated dependencies [15d30abdc66]
  - @modern-js/utils@2.31.2

## 2.31.1

### Patch Changes

- @modern-js/utils@2.31.1

## 2.31.0

### Patch Changes

- Updated dependencies [1882366]
  - @modern-js/utils@2.31.0

## 2.30.0

### Patch Changes

- @modern-js/utils@2.30.0

## 2.29.0

### Patch Changes

- Updated dependencies [e6b5355]
- Updated dependencies [93db783]
- Updated dependencies [cba7675]
- Updated dependencies [99052ea]
- Updated dependencies [1d71d2e]
  - @modern-js/utils@2.29.0

## 2.28.0

### Patch Changes

- Updated dependencies [00b58a7]
  - @modern-js/utils@2.28.0

## 2.27.0

### Patch Changes

- Updated dependencies [91d14b8]
- Updated dependencies [6d7104d]
  - @modern-js/utils@2.27.0

## 2.26.0

### Patch Changes

- @modern-js/utils@2.26.0

## 2.25.2

### Patch Changes

- Updated dependencies [63d8247]
- Updated dependencies [6651684]
- Updated dependencies [272646c]
- Updated dependencies [358ed24]
  - @modern-js/utils@2.25.2

## 2.25.1

### Patch Changes

- Updated dependencies [9f78d0c]
  - @modern-js/utils@2.25.1

## 2.25.0

### Patch Changes

- 4c4c0ad: feat: add named exports for all CLI plugins

  feat: 为各个 CLI 插件添加 named 导出

- Updated dependencies [5732c6a]
  - @modern-js/utils@2.25.0

## 2.24.0

### Patch Changes

- Updated dependencies [c882fbd]
- Updated dependencies [4a82c3b]
  - @modern-js/utils@2.24.0

## 2.23.1

### Patch Changes

- Updated dependencies [f08bbfc]
- Updated dependencies [a6b313a]
- Updated dependencies [8f2cab0]
  - @modern-js/utils@2.23.1

## 2.23.0

### Patch Changes

- 7e6fb5f: chore: publishConfig add provenance config

  chore: publishConfig 增加 provenance 配置

- c3216b5: chore: split the scheme into the plugin

  chore: 拆分 scheme 到插件内部

- Updated dependencies [7e6fb5f]
- Updated dependencies [a7a7ad7]
- Updated dependencies [6dec7c2]
- Updated dependencies [c3216b5]
  - @modern-js/utils@2.23.0

## 2.22.1

### Patch Changes

- Updated dependencies [e2848a2]
- Updated dependencies [d4045ed]
  - @modern-js/utils@2.22.1

## 2.22.0

### Patch Changes

- 3d48836: chore(deps): fix all missing peer dependencies

  chore(deps): 修复缺少的 peer dependencies

- Updated dependencies [3d48836]
- Updated dependencies [5050e8e]
  - @modern-js/utils@2.22.0

## 2.21.1

### Patch Changes

- @modern-js/utils@2.21.1

## 2.21.0

### Patch Changes

- 26dcf3a: chore: bump typescript to v5 in devDependencies

  chore: 升级 devDependencies 中的 typescript 版本到 v5

- Updated dependencies [e81eeaf]
- Updated dependencies [26dcf3a]
- Updated dependencies [056627f]
- Updated dependencies [0fc15ca]
- Updated dependencies [43b4e83]
- Updated dependencies [ad78387]
  - @modern-js/utils@2.21.0

## 2.20.0

### Patch Changes

- 6b9d90a: chore: remove @babel/runtime. add @swc/helper and enable `externalHelper` config.
  chore: 移除 @babel/runtime 依赖. 增加 @swc/helpers 依赖并且开启 `externalHelpers` 配置
- Updated dependencies [3c4e0a5]
- Updated dependencies [6b9d90a]
  - @modern-js/utils@2.20.0

## 2.19.1

### Patch Changes

- @modern-js/utils@2.19.1

## 2.19.0

### Patch Changes

- Updated dependencies [1134fe2]
  - @modern-js/utils@2.19.0

## 2.18.1

### Patch Changes

- @modern-js/utils@2.18.1

## 2.18.0

### Patch Changes

- @modern-js/utils@2.18.0

## 2.17.1

### Patch Changes

- @modern-js/utils@2.17.1

## 2.17.0

### Patch Changes

- @modern-js/utils@2.17.0

## 2.16.0

### Patch Changes

- 4e876ab: chore: package.json include the monorepo-relative directory

  chore: 在 package.json 中声明 monorepo 的子路径

- Updated dependencies [5954330]
- Updated dependencies [7596520]
- Updated dependencies [4e876ab]
  - @modern-js/utils@2.16.0

## 2.15.0

### Patch Changes

- @modern-js/utils@2.15.0

## 2.14.0

### Patch Changes

- Updated dependencies [4779152]
- Updated dependencies [9321bef]
- Updated dependencies [9b45c58]
- Updated dependencies [52d0cb1]
- Updated dependencies [60a81d0]
- Updated dependencies [dacef96]
- Updated dependencies [16399fd]
  - @modern-js/utils@2.14.0

## 2.13.4

### Patch Changes

- @modern-js/utils@2.13.4

## 2.13.3

### Patch Changes

- @modern-js/utils@2.13.3

## 2.13.2

### Patch Changes

- @modern-js/utils@2.13.2

## 2.13.1

### Patch Changes

- @modern-js/utils@2.13.1

## 2.13.0

### Patch Changes

- @modern-js/utils@2.13.0

## 2.12.0

### Patch Changes

- Updated dependencies [c2ca6c8]
- Updated dependencies [6d86e34]
  - @modern-js/utils@2.12.0

## 2.11.0

### Patch Changes

- Updated dependencies [cfb058f]
- Updated dependencies [0bd018b]
- Updated dependencies [5d624fd]
- Updated dependencies [e2466a1]
- Updated dependencies [02bb383]
- Updated dependencies [381a3b9]
- Updated dependencies [7a60f10]
- Updated dependencies [274b2e5]
- Updated dependencies [b9e1c54]
  - @modern-js/utils@2.11.0

## 2.10.0

### Patch Changes

- 0da32d0: chore: upgrade jest and puppeteer
  chore: 升级 jest 和 puppeteer 到 latest
- 0d9962b: fix: add types field in package.json
  fix: 添加 package.json 中的 types 字段
- Updated dependencies [0da32d0]
- Updated dependencies [fbefa7e]
- Updated dependencies [4d54233]
- Updated dependencies [6db4864]
  - @modern-js/utils@2.10.0

## 2.9.0

### Patch Changes

- @modern-js/utils@2.9.0

## 2.8.0

### Patch Changes

- 1f6ca2c7fb: fix: nested routes in ssg
  fix: 修复嵌套路由在 SSG 中的问题
- Updated dependencies [1104a9f18b]
- Updated dependencies [1f6ca2c7fb]
  - @modern-js/utils@2.8.0

## 2.7.0

### Minor Changes

- dcad887024: feat: support deferred data for streaming ssr
  feat: 流式渲染支持 deferred data

### Patch Changes

- 0de9e61292: fix: ssg error reporting inaccuracy problem

  fix: 修复 ssg 报错不准确的问题

- Updated dependencies [0f15fc597c]
- Updated dependencies [dcad887024]
- Updated dependencies [a4672f7c16]
- Updated dependencies [7fff9020e1]
- Updated dependencies [84bfb439b8]
  - @modern-js/utils@2.7.0

## 2.6.0

### Patch Changes

- Updated dependencies [e1f799e]
- Updated dependencies [7915ab3]
- Updated dependencies [0fe658a]
  - @modern-js/utils@2.6.0

## 2.5.0

### Patch Changes

- 89ca6cc: refactor: merge build-config into scripts/build

  refactor: 把 build-config 合并进 scripts/build

- 30614fa: chore: modify package.json entry fields and build config
  chore: 更改 package.json entry 字段以及构建配置
- Updated dependencies [30614fa]
- Updated dependencies [1b0ce87]
- Updated dependencies [11c053b]
  - @modern-js/utils@2.5.0

## 2.4.0

### Patch Changes

- Updated dependencies [98a2733]
- Updated dependencies [8c2db5f]
  - @modern-js/utils@2.4.0

## 2.3.0

### Patch Changes

- Updated dependencies [fd5a3ed]
- Updated dependencies [6ca1c0b]
- Updated dependencies [89b6739]
  - @modern-js/utils@2.3.0

## 2.2.0

### Patch Changes

- Updated dependencies [49eff0c]
  - @modern-js/utils@2.2.0

## 2.1.0

### Patch Changes

- Updated dependencies [837620c]
- Updated dependencies [8a9482c]
  - @modern-js/utils@2.1.0

## 2.0.2

### Patch Changes

- @modern-js/utils@2.0.2

## 2.0.1

### Patch Changes

- @modern-js/utils@2.0.1

## 2.0.0

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [edd1cfb1af]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [ffb2ed4]
- Updated dependencies [bbe4c4ab64]
  - @modern-js/utils@2.0.0

## 2.0.0-beta.7

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [edd1cfb1af]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [bbe4c4ab64]
  - @modern-js/utils@2.0.0-beta.7

## 2.0.0-beta.6

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- 6604f1b8b3: feat: support router basename
  feat: router 插件支持设置 basename
- cc971eabfc: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [7879e8f711]
- Updated dependencies [6aca875011]
- Updated dependencies [2e6031955e]
- Updated dependencies [7b7d12cf8f]
- Updated dependencies [7efeed4]
- Updated dependencies [92f0eade39]
- Updated dependencies [edd1cfb1af]
- Updated dependencies [cc971eabfc]
- Updated dependencies [5b9049f2e9]
- Updated dependencies [92004d1906]
- Updated dependencies [b8bbe036c7]
- Updated dependencies [d5a31df781]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [3bbea92b2a]
- Updated dependencies [b710adb843]
- Updated dependencies [ea7cf06257]
- Updated dependencies [bbe4c4ab64]
- Updated dependencies [e4558a0bc4]
- Updated dependencies [abf3421a75]
- Updated dependencies [543be9558e]
- Updated dependencies [14b712da84]
  - @modern-js/utils@2.0.0-beta.6

## 2.0.0-beta.4

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- 6604f1b: feat: support router basename
  feat: router 插件支持设置 basename
- cc971eabfc: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [7879e8f]
- Updated dependencies [6aca875]
- Updated dependencies [2e6031955e]
- Updated dependencies [7b7d12c]
- Updated dependencies [92f0eade39]
- Updated dependencies [edd1cfb1af]
- Updated dependencies [cc971eabfc]
- Updated dependencies [5b9049f2e9]
- Updated dependencies [92004d1906]
- Updated dependencies [b8bbe036c7]
- Updated dependencies [d5a31df781]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [3bbea92b2a]
- Updated dependencies [b710adb843]
- Updated dependencies [ea7cf06]
- Updated dependencies [bbe4c4a]
- Updated dependencies [e4558a0]
- Updated dependencies [abf3421a75]
- Updated dependencies [543be9558e]
- Updated dependencies [14b712da84]
  - @modern-js/utils@2.0.0-beta.4

## 2.0.0-beta.3

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- 6604f1b: feat: support router basename
  feat: router 插件支持设置 basename
- cc971eabfc: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [6aca875]
- Updated dependencies [2e60319]
- Updated dependencies [92f0eade39]
- Updated dependencies [edd1cfb1af]
- Updated dependencies [cc971eabfc]
- Updated dependencies [5b9049f2e9]
- Updated dependencies [92004d1906]
- Updated dependencies [b8bbe036c7]
- Updated dependencies [d5a31df781]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [3bbea92b2a]
- Updated dependencies [b710adb]
- Updated dependencies [ea7cf06]
- Updated dependencies [bbe4c4a]
- Updated dependencies [e4558a0]
- Updated dependencies [abf3421a75]
- Updated dependencies [543be9558e]
- Updated dependencies [14b712da84]
  - @modern-js/utils@2.0.0-beta.3

## 2.0.0-beta.2

### Major Changes

- dda38c9c3e: chore: v2

### Patch Changes

- cc971eabfc: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [92f0ead]
- Updated dependencies [edd1cfb1af]
- Updated dependencies [cc971eabfc]
- Updated dependencies [5b9049f2e9]
- Updated dependencies [92004d1]
- Updated dependencies [b8bbe036c7]
- Updated dependencies [d5a31df781]
- Updated dependencies [dda38c9c3e]
- Updated dependencies [3bbea92b2a]
- Updated dependencies [abf3421a75]
- Updated dependencies [543be9558e]
- Updated dependencies [14b712da84]
  - @modern-js/utils@2.0.0-beta.2

## 2.0.0-beta.1

### Major Changes

- dda38c9: chore: v2

### Patch Changes

- cc971eabfc: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb571: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [92f0ead]
- Updated dependencies [edd1cfb1af]
- Updated dependencies [cc971eabfc]
- Updated dependencies [5b9049f]
- Updated dependencies [92004d1]
- Updated dependencies [b8bbe036c7]
- Updated dependencies [d5a31df781]
- Updated dependencies [dda38c9]
- Updated dependencies [3bbea92b2a]
- Updated dependencies [abf3421]
- Updated dependencies [543be9558e]
- Updated dependencies [14b712d]
  - @modern-js/utils@2.0.0-beta.1

## 2.0.0-beta.0

### Major Changes

- dda38c9: chore: v2

### Patch Changes

- cc971eabf: refactor: move server plugin load logic in `@modern-js/core`
  refactor：移除在 `@modern-js/core` 中的 server 插件加载逻辑
- 8b8e1bb57: feat: support nested routes
  feat: 支持嵌套路由
- Updated dependencies [edd1cfb1a]
- Updated dependencies [cc971eabf]
- Updated dependencies [5b9049f]
- Updated dependencies [b8bbe036c]
- Updated dependencies [d5a31df78]
- Updated dependencies [dda38c9]
- Updated dependencies [3bbea92b2]
- Updated dependencies [abf3421]
- Updated dependencies [543be95]
- Updated dependencies [14b712d]
  - @modern-js/utils@2.0.0-beta.0

## 1.21.2

### Patch Changes

- @modern-js/utils@1.21.2

## 1.21.1

### Patch Changes

- @modern-js/utils@1.21.1

## 1.21.0

### Patch Changes

- @modern-js/utils@1.21.0

## 1.20.1

### Patch Changes

- Updated dependencies [49515c5]
  - @modern-js/utils@1.20.1

## 1.20.0

### Patch Changes

- Updated dependencies [d5d570b]
- Updated dependencies [4ddc185]
- Updated dependencies [df8ee7e]
- Updated dependencies [8c05089]
  - @modern-js/utils@1.20.0

## 1.19.0

### Patch Changes

- @modern-js/utils@1.19.0

## 1.18.1

### Patch Changes

- Updated dependencies [9fcfbd4]
- Updated dependencies [6c2c745]
  - @modern-js/utils@1.18.1

## 1.18.0

### Patch Changes

- Updated dependencies [8280920]
- Updated dependencies [5227370]
- Updated dependencies [7928bae]
  - @modern-js/utils@1.18.0

## 1.17.0

### Patch Changes

- Updated dependencies [1b9176f]
- Updated dependencies [77d3a38]
- Updated dependencies [151329d]
- Updated dependencies [5af9472]
- Updated dependencies [6b6a534]
- Updated dependencies [6b43a2b]
- Updated dependencies [a7be124]
- Updated dependencies [31547b4]
  - @modern-js/utils@1.17.0

## 1.16.0

### Minor Changes

- 1100dd58c: chore: support react 18

  chore: 支持 React 18

### Patch Changes

- Updated dependencies [641592f52]
- Updated dependencies [3904b30a5]
- Updated dependencies [1100dd58c]
- Updated dependencies [e04e6e76a]
- Updated dependencies [81c66e4a4]
- Updated dependencies [2c305b6f5]
  - @modern-js/utils@1.16.0

## 1.15.0

### Patch Changes

- Updated dependencies [8658a78]
- Updated dependencies [05d4a4f]
- Updated dependencies [ad05af9]
- Updated dependencies [5d53d1c]
- Updated dependencies [37cd159]
  - @modern-js/utils@1.15.0

## 1.2.16

### Patch Changes

- 5876e63: fix: the SSG callback is called once for each baseUrl, when a user configures multiple baseUrl.
  fix: 当用户配置了多个 baseUrl 时，将会为每个 baseUrl 调用一次 SSG 回调函数。
- Updated dependencies [4fc801f]
- Updated dependencies [c8614b8]
  - @modern-js/utils@1.8.0

## 1.2.15

### Patch Changes

- d6b7383: ssg load plugin correctly
- Updated dependencies [dc4676b]
  - @modern-js/utils@1.7.12

## 1.2.14

### Patch Changes

- a1198d509: feat: bump babel 7.18.0

## 1.2.13

### Patch Changes

- 6c8ab42dd: optimize whether to do SSR bundle

## 1.2.12

### Patch Changes

- d32f35134: chore: add modern/jest/eslint/ts config files to .npmignore
- Updated dependencies [d32f35134]
- Updated dependencies [6ae4a34ae]
- Updated dependencies [b80229c79]
- Updated dependencies [948cc4436]
  - @modern-js/utils@1.7.3

## 1.2.11

### Patch Changes

- 69a728375: fix: remove exports.jsnext:source after publish
- Updated dependencies [cd7346b0d]
- Updated dependencies [69a728375]
  - @modern-js/utils@1.7.2

## 1.2.10

### Patch Changes

- 895fa0ff: chore: using "workspace:\*" in devDependencies
- b54a15ed: fix ssg with server plugin
- Updated dependencies [2d155c4c]
- Updated dependencies [123e432d]
- Updated dependencies [e5a9b26d]
- Updated dependencies [0b26b93b]
- Updated dependencies [123e432d]
- Updated dependencies [f9f66ef9]
- Updated dependencies [592edabc]
- Updated dependencies [895fa0ff]
- Updated dependencies [3578913e]
- Updated dependencies [1c3beab3]
  - @modern-js/utils@1.6.0

## 1.2.9

### Patch Changes

- 04ae5262: chore: bump @modern-js/utils to v1.4.1 in dependencies
- 60f7d8bf: feat: add tests dir to npmignore
- Updated dependencies [b8599d09]
- Updated dependencies [60f7d8bf]
- Updated dependencies [3bf4f8b0]
  - @modern-js/utils@1.5.0

## 1.2.8

### Patch Changes

- 046e58aa: fix: plugin-analyze and plugin-ssg should not import method from core
- Updated dependencies [77ff9754]
- Updated dependencies [d2d1d6b2]
- Updated dependencies [07a4887e]
- Updated dependencies [ea2ae711]
- Updated dependencies [17d0cc46]
- Updated dependencies [d2d1d6b2]
  - @modern-js/utils@1.4.0

## 1.2.7

### Patch Changes

- bebb39b6: chore: improve devDependencies and peerDependencies
- 132f7b53: feat: move config declarations to @modern-js/core
- Updated dependencies [132f7b53]
  - @modern-js/utils@1.3.7

## 1.2.6

### Patch Changes

- c7dc7f54: migrate to new plugin style
- Updated dependencies [5bf5868d]
  - @modern-js/utils@1.3.5

## 1.2.5

### Patch Changes

- 73306c0d: fix ssg type
- 59010b7a: rewrite server lifecycle, add unit test
- aed9912e: fix: output.ssg type error
- Updated dependencies [cc5e8001]
- Updated dependencies [2520ea86]
- Updated dependencies [db43dce6]
- Updated dependencies [e81fd9b7]
- Updated dependencies [1c411e71]
  - @modern-js/core@1.4.6
  - @modern-js/utils@1.3.4

## 1.2.4

### Patch Changes

- 02fb4146: support product server
- cc8501c1: fix ssg build after modify server
- Updated dependencies [969f172f]
- Updated dependencies [4c792f68]
- Updated dependencies [4b5d4bf4]
- Updated dependencies [62f5b8c8]
- Updated dependencies [55e18278]
- Updated dependencies [4499a674]
- Updated dependencies [403f5169]
- Updated dependencies [a7f42f48]
  - @modern-js/core@1.4.4
  - @modern-js/utils@1.3.3

## 1.2.3

### Patch Changes

- 1e17ef11: fix: fix ssg with new plugin route logic
- Updated dependencies [53aca274]
- Updated dependencies [78279953]
- Updated dependencies [e116ace5]
- Updated dependencies [4d72edea]
  - @modern-js/core@1.4.1
  - @modern-js/utils@1.3.1

## 1.2.2

### Patch Changes

- 5a7901d7: fix ssg url
- Updated dependencies [d9cc5ea9]
- Updated dependencies [bd819a8d]
- Updated dependencies [ec4dbffb]
- Updated dependencies [d099e5c5]
- Updated dependencies [bada2879]
- Updated dependencies [24f616ca]
- Updated dependencies [bd819a8d]
  - @modern-js/core@1.4.0
  - @modern-js/utils@1.3.0

## 1.2.1

### Patch Changes

- 83166714: change .npmignore
- Updated dependencies [83166714]
- Updated dependencies [c3de9882]
- Updated dependencies [33ff48af]
  - @modern-js/core@1.3.2
  - @modern-js/utils@1.2.2

## 1.2.0

### Minor Changes

- cfe11628: Make Modern.js self bootstraping

### Patch Changes

- Updated dependencies [2da09c69]
- Updated dependencies [fc71e36f]
- Updated dependencies [c3d46ee4]
- Updated dependencies [cfe11628]
  - @modern-js/utils@1.2.0
  - @modern-js/core@1.3.0

## 1.1.2

### Patch Changes

- d73ff455: support multi process product
- d73ff455: support multi process product
- d73ff455: support multi process product
- d73ff455: support multi process product
- d73ff455: support multi process product
- Updated dependencies [d927bc83]
- Updated dependencies [d73ff455]
- Updated dependencies [9c1ab865]
- Updated dependencies [d73ff455]
- Updated dependencies [d73ff455]
- Updated dependencies [d73ff455]
- Updated dependencies [d73ff455]
  - @modern-js/utils@1.1.4
  - @modern-js/core@1.1.4

## 1.1.1

### Patch Changes

- 0fa83663: support more .env files
- Updated dependencies [6f7fe574]
- Updated dependencies [0fa83663]
- Updated dependencies [f594fbc8]
  - @modern-js/core@1.1.2
  - @modern-js/utils@1.1.2

## 1.1.0

### Minor Changes

- 96119db2: Relese v1.1.0

### Patch Changes

- Updated dependencies [96119db2]
  - @modern-js/core@1.1.0
  - @modern-js/utils@1.1.0

## 1.0.0

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 0fd196e: feat: fix bugs
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [0fd196e]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0
  - @modern-js/babel-chain@1.0.0
  - @modern-js/utils@1.0.0

## 1.0.0-rc.23

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 0fd196e: feat: fix bugs
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [0fd196e]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.23
  - @modern-js/babel-chain@1.0.0-rc.23
  - @modern-js/utils@1.0.0-rc.23

## 1.0.0-rc.22

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 0fd196e: feat: fix bugs
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [0fd196e]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.22
  - @modern-js/babel-chain@1.0.0-rc.22
  - @modern-js/utils@1.0.0-rc.22

## 1.0.0-rc.21

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 0fd196e: feat: fix bugs
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [0fd196e]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.21
  - @modern-js/babel-chain@1.0.0-rc.21
  - @modern-js/utils@1.0.0-rc.21

## 1.0.0-rc.20

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- feat: fix bugs
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [undefined]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.20
  - @modern-js/babel-chain@1.0.0-rc.20
  - @modern-js/utils@1.0.0-rc.20

## 1.0.0-rc.19

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.19
  - @modern-js/babel-chain@1.0.0-rc.19
  - @modern-js/utils@1.0.0-rc.19

## 1.0.0-rc.18

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 204c626: feat: initial
- 63be0a5: fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [204c626]
- Updated dependencies [63be0a5]
  - @modern-js/core@1.0.0-rc.18
  - @modern-js/babel-chain@1.0.0-rc.18
  - @modern-js/utils@1.0.0-rc.18

## 1.0.0-rc.17

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 204c626: feat: initial
- fix: #118 #104
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [204c626]
- Updated dependencies [undefined]
  - @modern-js/core@1.0.0-rc.17
  - @modern-js/babel-chain@1.0.0-rc.17
  - @modern-js/utils@1.0.0-rc.17

## 1.0.0-rc.16

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.16
  - @modern-js/babel-chain@1.0.0-rc.16
  - @modern-js/utils@1.0.0-rc.16

## 1.0.0-rc.15

### Patch Changes

- 224f7fe: fix server route match
- 30ac27c: feat: add generator package description
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [30ac27c]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.15
  - @modern-js/babel-chain@1.0.0-rc.15
  - @modern-js/utils@1.0.0-rc.15

## 1.0.0-rc.14

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.14
  - @modern-js/babel-chain@1.0.0-rc.14
  - @modern-js/utils@1.0.0-rc.14

## 1.0.0-rc.13

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.13
  - @modern-js/babel-chain@1.0.0-rc.13
  - @modern-js/utils@1.0.0-rc.13

## 1.0.0-rc.12

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.12
  - @modern-js/babel-chain@1.0.0-rc.12
  - @modern-js/utils@1.0.0-rc.12

## 1.0.0-rc.11

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.11
  - @modern-js/babel-chain@1.0.0-rc.11
  - @modern-js/utils@1.0.0-rc.11

## 1.0.0-rc.10

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.10
  - @modern-js/babel-chain@1.0.0-rc.10
  - @modern-js/utils@1.0.0-rc.10

## 1.0.0-rc.9

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.9
  - @modern-js/babel-chain@1.0.0-rc.9
  - @modern-js/utils@1.0.0-rc.9

## 1.0.0-rc.8

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.8
  - @modern-js/babel-chain@1.0.0-rc.8
  - @modern-js/utils@1.0.0-rc.8

## 1.0.0-rc.7

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.7
  - @modern-js/babel-chain@1.0.0-rc.7
  - @modern-js/utils@1.0.0-rc.7

## 1.0.0-rc.6

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.6
  - @modern-js/babel-chain@1.0.0-rc.6
  - @modern-js/utils@1.0.0-rc.6

## 1.0.0-rc.5

### Patch Changes

- 224f7fe: fix server route match
- 204c626: feat: initial
- Updated dependencies [224f7fe]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.5
  - @modern-js/babel-chain@1.0.0-rc.5
  - @modern-js/utils@1.0.0-rc.5

## 1.0.0-rc.4

### Patch Changes

- fix server route match
- 204c626: feat: initial
- Updated dependencies [undefined]
- Updated dependencies [204c626]
  - @modern-js/core@1.0.0-rc.4
  - @modern-js/babel-chain@1.0.0-rc.4
  - @modern-js/utils@1.0.0-rc.4

## 1.0.0-rc.3

### Patch Changes

- feat: initial
- Updated dependencies [undefined]
  - @modern-js/core@1.0.0-rc.3
  - @modern-js/babel-chain@1.0.0-rc.3
  - @modern-js/utils@1.0.0-rc.3
