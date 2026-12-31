# @modern-js/builder

## 3.20.0

### Patch Changes

- @modern-js/utils@3.20.0

## 3.19.0

### Patch Changes

- f683543: fix(builder): bump @rsbuild/plugin-typed-css-modules to 1.3.2 and wait for CSS Modules declarations before type checking

  fix(builder): 升级 @rsbuild/plugin-typed-css-modules 到 1.3.2，并在开启 CSS Modules 类型声明生成时等待声明落盘后再启动类型检查

- Updated dependencies [0460313]
  - @modern-js/utils@3.19.0

## 3.18.0

### Patch Changes

- 7f187c6: fix: provide @rspack/core in app-tools for builder plugins and align @swc/helpers with Rsbuild across packages

  fix: 在 app-tools 中为构建插件提供 @rspack/core，并将各包的 @swc/helpers 依赖范围与 Rsbuild 对齐

- Updated dependencies [7f187c6]
- Updated dependencies [3f36fb1]
  - @modern-js/utils@3.18.0

## 3.17.0

### Patch Changes

- 82fb29d: fix(builder): generate entry HTML with the configured Document when `tools.htmlPlugin` is `true`

  fix(builder): 修复显式设置 `tools.htmlPlugin: true` 时构建失败的问题，使入口 HTML 仍按配置的 Document 生成

- Updated dependencies [626f9f8]
- Updated dependencies [2b3359b]
- Updated dependencies [2b3359b]
- Updated dependencies [2be0440]
  - @modern-js/utils@3.17.0

## 3.16.1

### Patch Changes

- @modern-js/utils@3.16.1

## 3.16.0

### Patch Changes

- 2d231e6: feat: point type errors caused by the 3.14 tsconfig base change at the upgrade guide

  feat: 类型检查报错中由 3.14 tsconfig base 变更导致的错误会提示查看升级指南

- a5c80e8: chore(deps): upgrade @rsbuild/core to 2.3.9, which includes Rspack 2.3.7

  chore(deps): 将 @rsbuild/core 升级至 2.3.9，包含 Rspack 2.3.7

- Updated dependencies [ee495ab]
- Updated dependencies [2d231e6]
- Updated dependencies [2d231e6]
- Updated dependencies [2d231e6]
  - @modern-js/utils@3.16.0

## 3.15.0

### Patch Changes

- @modern-js/utils@3.15.0

## 3.14.0

### Patch Changes

- 3fb216e: Upgrade @rsbuild/core to 2.3.4.

  将 @rsbuild/core 升级至 2.3.4。

- Updated dependencies [6b8fe32]
  - @modern-js/utils@3.14.0

## 3.13.0

### Patch Changes

- e950060: Upgrade @rsbuild/core to 2.3.3.

  将 @rsbuild/core 升级至 2.3.3。

- Updated dependencies [2d22b2c]
  - @modern-js/utils@3.13.0

## 3.12.0

### Patch Changes

- Updated dependencies [b35f295]
- Updated dependencies [67fc367]
- Updated dependencies [d378801]
  - @modern-js/utils@3.12.0

## 3.11.3

### Patch Changes

- 4d498bb: Upgrade @rsbuild/core to 2.3.2, which includes Rspack 2.3.2.

  将 @rsbuild/core 升级至 2.3.2，其中包含 Rspack 2.3.2。

  - @modern-js/utils@3.11.3

## 3.11.2

### Patch Changes

- @modern-js/utils@3.11.2

## 3.11.1

### Patch Changes

- fc6ee73: Upgrade @rsbuild/core to 2.3.1.

  将 @rsbuild/core 升级至 2.3.1。

  - @modern-js/utils@3.11.1

## 3.11.0

### Patch Changes

- @modern-js/utils@3.11.0

## 3.10.4

### Patch Changes

- @modern-js/utils@3.10.4

## 3.10.3

### Patch Changes

- @modern-js/utils@3.10.3

## 3.10.2

### Patch Changes

- 0c7dad2: perf: skip importing `html-minifier-terser` when HTML minification is disabled, such as in development

  perf: 在 HTML 压缩未启用时（例如开发模式）跳过加载 `html-minifier-terser`

  - @modern-js/utils@3.10.2

## 3.10.1

### Patch Changes

- @modern-js/utils@3.10.1

## 3.10.0

### Patch Changes

- da0fe78: chore: upgrade Rsbuild to v2.2.13

  chore: 升级 Rsbuild 至 v2.2.13

- 7d9f0bb: chore(deps): upgrade Rsbuild to v2.2.12.

  chore(deps): 升级 Rsbuild 到 v2.2.12。

  - @modern-js/utils@3.10.0

## 3.9.3

### Patch Changes

- 9f475f6: chore: upgrade Rsbuild to v2.2.9

  chore: 升级 Rsbuild 至 v2.2.9

- a851cf4: feat(builder): `tools.less` / `tools.sass` accept the full Rsbuild plugin options and add `tools.svgr`, so plugin-level options such as `parallel` can be configured; the legacy forms keep working and are marked deprecated.

  feat(builder): `tools.less` / `tools.sass` 支持传入 Rsbuild 插件完整选项并新增 `tools.svgr`，可配置 `parallel` 等插件级选项；旧写法继续生效并标记废弃。

  - @modern-js/utils@3.9.3

## 3.9.2

### Patch Changes

- b4dec57: chore: upgrade Rsbuild to v2.2.6

  chore: 升级 Rsbuild 至 v2.2.6

- e2bbad2: chore: upgrade Rsbuild to v2.2.7

  chore: 升级 Rsbuild 至 v2.2.7

  - @modern-js/utils@3.9.2

## 3.9.1

### Patch Changes

- 4af5bf0: Upgrade Rsbuild to 2.2.4 and support its stricter bundler chain types, preserving service worker library options and handling non-string public paths in asset prefix templates.

  升级 Rsbuild 至 2.2.4，兼容更严格的 bundler chain 类型，保留 service worker 的 library 配置，并在 assetPrefix 模板中处理非字符串 publicPath。

  - @modern-js/utils@3.9.1

## 3.9.0

### Patch Changes

- @modern-js/utils@3.9.0

## 3.8.3

### Patch Changes

- 3748f08: chore: upgrade Rsbuild to v2.2.0-rc.0 and the SWC plugin to the latest version

  chore: 升级 Rsbuild 至 v2.2.0-rc.0，并将 SWC 插件升级至最新版本

- 546e96e: chore: upgrade Rsbuild dependencies to the latest versions

  chore: 升级 Rsbuild 相关依赖至最新版本

  - @modern-js/utils@3.8.3

## 3.8.2

### Patch Changes

- @modern-js/utils@3.8.2

## 3.8.1

### Patch Changes

- @modern-js/utils@3.8.1

## 3.8.0

### Patch Changes

- f0abf7e: fix: respect output.module for service-worker environment output
  fix: 在 service-worker 环境中遵循 output.module 输出配置
- Updated dependencies [b3a0709]
  - @modern-js/utils@3.8.0

## 3.7.0

### Minor Changes

- 65dd786: feat(builder): add `source.reactCompiler` to enable React Compiler via Rspack's built-in SWC implementation
  feat(builder): 新增 `source.reactCompiler` 配置，基于 Rspack 内置 SWC 的 Rust 版 React Compiler 提供一键开启能力

### Patch Changes

- @modern-js/utils@3.7.0

## 3.6.0

### Patch Changes

- @modern-js/utils@3.6.0

## 3.5.0

### Patch Changes

- 0f44558: chore(builder): upgrade @rsbuild/plugin-type-check to 1.5.0
  chore(builder): 升级 @rsbuild/plugin-type-check 到 1.5.0
  - @modern-js/utils@3.5.0

## 3.4.0

### Minor Changes

- cf1f189: feat(builder): support customizing RSC server/client environment names via `server.rsc.environments`

  `server.rsc` now accepts an object form `{ environments?: { server?: string; client?: string } }` in addition to a boolean. This forwards the existing `environments` option of `rsbuild-plugin-rsc`, letting frameworks that declare their own Rsbuild environments map RSC onto them instead of having the plugin create new empty `server`/`client` environments (which otherwise fall back to the default `./src` entry and fail to resolve in non-convention setups). Passing `true`/`false` keeps the previous default behavior, so the change is fully backward compatible.

  feat(builder): 支持通过 `server.rsc.environments` 自定义 RSC server/client 环境名

  `server.rsc` 在原有 boolean 之外新增对象形式 `{ environments?: { server?: string; client?: string } }`，透传 `rsbuild-plugin-rsc` 已有的 `environments` 选项，使已声明自有 Rsbuild 环境的框架可将 RSC 映射到这些环境，而不必让插件新建空的 `server`/`client` 环境（否则会回落到默认入口 `./src` 而无法解析）。传 `true`/`false` 时行为不变，完全向后兼容。

### Patch Changes

- @modern-js/utils@3.4.0

## 3.3.0

### Patch Changes

- 2e85455: feat(builder): support TypeScript Go checks through `tools.tsChecker`

  feat(builder): 通过 `tools.tsChecker` 支持 TypeScript Go 类型检查

  - @modern-js/utils@3.3.0

## 3.2.2

### Patch Changes

- @modern-js/utils@3.2.2

## 3.2.1

### Patch Changes

- Updated dependencies [2aa5253]
  - @modern-js/utils@3.2.1

## 3.2.0

### Patch Changes

- @modern-js/utils@3.2.0

## 3.1.5

### Patch Changes

- 95a9645: chore: upgrade @rsbuild dependencies to v2.0.0

  chore: 升级 @rsbuild 相关依赖至 v2.0.0

  - @modern-js/utils@3.1.5

## 3.1.4

### Patch Changes

- @modern-js/utils@3.1.4

## 3.1.3

### Patch Changes

- @modern-js/utils@3.1.3

## 3.1.2

### Patch Changes

- @modern-js/utils@3.1.2

## 3.1.1

### Patch Changes

- @modern-js/utils@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [65a06b3]
- Updated dependencies [0fc8c26]
  - @modern-js/utils@3.1.0

## 3.0.5

### Patch Changes

- @modern-js/utils@3.0.5

## 3.0.4

### Patch Changes

- @modern-js/utils@3.0.4

## 3.0.3

### Patch Changes

- a270428: fix(builder): check original config to determine if inlineScripts was explicitly set by user

  fix(builder): 通过检查原始配置来判断 inlineScripts 是否由用户显式设置

- ece3967: fix: inlineScripts should not takes the default value when set to false
  fix: inlineScripts 设置为 false 时不应取默认值
  - @modern-js/utils@3.0.3

## 3.0.2

### Patch Changes

- dcf43b8: feat: support rspack builtin rsc
  feat: 使用 rspack 内置的 rsc 插件
- 28cf50a: fix: should support windows path in server-entry route pattern
  fix: route pattern 中应该支持 windows 系统路径
  - @modern-js/utils@3.0.2

## 3.0.1

### Patch Changes

- 7a278a6: fix(builder)!: align postcss object behavior with Rsbuild, make postcss object override instead of merge

  fix(builder)!: postcss 对象的行为与 Rsbuild 对齐，变为覆盖而不是合并

  - @modern-js/flight-server-transform-plugin@3.0.1
  - @modern-js/utils@3.0.1

## 3.0.0

### Patch Changes

- @modern-js/utils@3.0.0
- @modern-js/flight-server-transform-plugin@3.0.0

## 3.0.0-alpha.2

### Patch Changes

- @modern-js/utils@3.0.0-alpha.2
- @modern-js/flight-server-transform-plugin@3.0.0-alpha.2

## 3.0.0-alpha.1

### Patch Changes

- @modern-js/utils@3.0.0-alpha.1
- @modern-js/flight-server-transform-plugin@3.0.0-alpha.1

## 3.0.0-alpha.0

### Patch Changes

- @modern-js/utils@3.0.0-alpha.0
- @modern-js/flight-server-transform-plugin@3.0.0-alpha.0

## 2.68.1

### Patch Changes

- 0d98723: feat: support rsc for spa projects
  feat: 为 SPA 项目支持 RSC
- Updated dependencies [0d98723]
  - @modern-js/flight-server-transform-plugin@2.68.1
  - @modern-js/babel-preset@2.68.1
  - @modern-js/utils@2.68.1

## 2.68.0

### Patch Changes

- d68f93c: fix: keep the default behavior of scope for compiling JS when use webpack after upgrade to Rsbuild 1.4
  fix: 升级到 Rsbuild 1.4 后，如果使用 Webpack 构建，保持默认的 JS 编译范围
- 4cc0a22: feat: support resolve configuration in rsbuild.
  feat: 支持 rsbuild 的 resolve 配置。
  - @modern-js/utils@2.68.0
  - @modern-js/babel-preset@2.68.0
  - @modern-js/flight-server-transform-plugin@2.68.0

## 2.67.11

### Patch Changes

- @modern-js/babel-preset@2.67.11
- @modern-js/flight-server-transform-plugin@2.67.11
- @modern-js/utils@2.67.11

## 2.67.10

### Patch Changes

- @modern-js/babel-preset@2.67.10
- @modern-js/flight-server-transform-plugin@2.67.10
- @modern-js/utils@2.67.10

## 2.67.9

### Patch Changes

- 474aa1e: feat: export APIs to support modern.js rsbuild storybook addon
  feat: 暴露 createStorybookOptions 和 resolveStorybookOptions API 支持 storybook 插件
  - @modern-js/babel-preset@2.67.9
  - @modern-js/flight-server-transform-plugin@2.67.9
  - @modern-js/utils@2.67.9

## 2.67.8

### Patch Changes

- b82323b: fix: ensure that each environment has its own babel options
  fix: 确保不同环境都有自己独立的 babel 配置对象
- Updated dependencies [23c8201]
  - @modern-js/utils@2.67.8
  - @modern-js/babel-preset@2.67.8
  - @modern-js/flight-server-transform-plugin@2.67.8

## 2.67.7

### Patch Changes

- @modern-js/babel-preset@2.67.7
- @modern-js/flight-server-transform-plugin@2.67.7
- @modern-js/utils@2.67.7

## 2.67.6

### Patch Changes

- @modern-js/utils@2.67.6
- @modern-js/babel-preset@2.67.6
- @modern-js/flight-server-transform-plugin@2.67.6

## 2.67.5

### Patch Changes

- @modern-js/babel-preset@2.67.5
- @modern-js/flight-server-transform-plugin@2.67.5
- @modern-js/utils@2.67.5

## 2.67.4

### Patch Changes

- ec9aa92: chore(deps): update Rsbuild to 1.3.11
  - @modern-js/babel-preset@2.67.4
  - @modern-js/flight-server-transform-plugin@2.67.4
  - @modern-js/utils@2.67.4

## 2.67.3

### Patch Changes

- @modern-js/utils@2.67.3
- @modern-js/babel-preset@2.67.3
- @modern-js/flight-server-transform-plugin@2.67.3

## 2.67.2

### Patch Changes

- @modern-js/babel-preset@2.67.2
- @modern-js/flight-server-transform-plugin@2.67.2
- @modern-js/utils@2.67.2

## 2.67.1

### Patch Changes

- Updated dependencies [1d96265]
  - @modern-js/utils@2.67.1
  - @modern-js/babel-preset@2.67.1
  - @modern-js/flight-server-transform-plugin@2.67.1

## 2.67.0

### Patch Changes

- @modern-js/babel-preset@2.67.0
- @modern-js/flight-server-transform-plugin@2.67.0
- @modern-js/utils@2.67.0

## 2.66.0

### Patch Changes

- @modern-js/babel-preset@2.66.0
- @modern-js/flight-server-transform-plugin@2.66.0
- @modern-js/utils@2.66.0

## 2.65.5

### Patch Changes

- 58a1afd: feat: improve support rsc with rspack
  feat: 完善 rspack 下对 rsc 的支持
- 037bb48: fix: postcss.config not works
  - @modern-js/babel-preset@2.65.5
  - @modern-js/flight-server-transform-plugin@2.65.5
  - @modern-js/utils@2.65.5

## 2.65.4

### Patch Changes

- 49bedb9: fix: should not escape windows path when use transformLodash
- Updated dependencies [0d47cb8]
  - @modern-js/utils@2.65.4
  - @modern-js/babel-preset@2.65.4
  - @modern-js/flight-server-transform-plugin@2.65.4

## 2.65.3

### Patch Changes

- @modern-js/utils@2.65.3
- @modern-js/babel-preset@2.65.3
- @modern-js/flight-server-transform-plugin@2.65.3

## 2.65.2

### Patch Changes

- 1f83d96: fix(render): fork react-server-dom-webpack to avoid warnings about installing dependencies
  fix(render): 内置 react-server-dom-webpack 到 packages/toolkit/utils/compiled 中，避免安装依赖的警告
- Updated dependencies [1f83d96]
  - @modern-js/utils@2.65.2
  - @modern-js/babel-preset@2.65.2
  - @modern-js/flight-server-transform-plugin@2.65.2

## 2.65.1

### Patch Changes

- bee51bb: fix: update rsbuild styled-components plugin
  fix: 更新 rsbuild styled-components 插件
  - @modern-js/babel-preset@2.65.1
  - @modern-js/flight-server-transform-plugin@2.65.1
  - @modern-js/utils@2.65.1

## 2.65.0

### Patch Changes

- 0dcd5ea: fix: support add frameworkConfigPath to buildCache.buildDependencies when rspack build
  - @modern-js/babel-preset@2.65.0
  - @modern-js/flight-server-transform-plugin@2.65.0
  - @modern-js/utils@2.65.0

## 2.64.3

### Patch Changes

- @modern-js/babel-preset@2.64.3
- @modern-js/flight-server-transform-plugin@2.64.3
- @modern-js/utils@2.64.3

## 2.64.2

### Patch Changes

- f8b5ea9: feat: bump rsbuild & rspack 1.2.x
- 37afe36: fix: compat chain.cache true
  - @modern-js/utils@2.64.2
  - @modern-js/babel-preset@2.64.2
  - @modern-js/flight-server-transform-plugin@2.64.2

## 2.64.1

### Patch Changes

- @modern-js/babel-preset@2.64.1
- @modern-js/utils@2.64.1

## 2.64.0

### Patch Changes

- @modern-js/babel-preset@2.64.0
- @modern-js/utils@2.64.0

## 2.63.7

### Patch Changes

- @modern-js/babel-preset@2.63.7
- @modern-js/utils@2.63.7

## 2.63.6

### Patch Changes

- @modern-js/babel-preset@2.63.6
- @modern-js/utils@2.63.6

## 2.63.5

### Patch Changes

- a36d683: fix(cssnano): cssnano `normalizeUrl` optimization breaks resolving of CSS files
  fix(cssnano): cssnano `normalizeUrl` 优化导致 CSS 文件无法正确 resolving
  - @modern-js/babel-preset@2.63.5
  - @modern-js/utils@2.63.5

## 2.63.4

### Patch Changes

- @modern-js/babel-preset@2.63.4
- @modern-js/utils@2.63.4

## 2.63.3

### Patch Changes

- @modern-js/babel-preset@2.63.3
- @modern-js/utils@2.63.3

## 2.63.2

### Patch Changes

- 5fc95f7: feat(app-tools): enable Rsbuild CLI shortcuts
- 53e3ae0: fix: React is undefined while using react@16.14.0 and webpack mode
  fix: 使用 react@16.14.0 且在 webpack 模式下时报错 React is undefined
- e6980aa: feat: support enable lightningcssLoader
- 809c64e: feat(uni-builder): support environment tools.babel config
- Updated dependencies [5fc95f7]
- Updated dependencies [53e3ae0]
  - @modern-js/utils@2.63.2
  - @modern-js/babel-preset@2.63.2

## 2.63.1

### Patch Changes

- c85ba7f: fix: uni-builder plugins should be registered earlier than user plugins
- 30f77f6: chore(deps): pin rsbuild version
  - @modern-js/babel-preset@2.63.1
  - @modern-js/utils@2.63.1

## 2.63.0

### Patch Changes

- 93f50f4: fix: output.sourceMap not works
- 4cf8833: fix(uni-builder): bump postcss plugin to support cyclic variables
- 89117d8: chore(deps): bump @rsbuild/plugin-type-check v1.1
  - @modern-js/babel-preset@2.63.0
  - @modern-js/utils@2.63.0

## 2.62.1

### Patch Changes

- 2a857a3: feat: bump rsbuild version
  - @modern-js/babel-preset@2.62.1
  - @modern-js/utils@2.62.1

## 2.62.0

### Patch Changes

- @modern-js/babel-preset@2.62.0
- @modern-js/utils@2.62.0

## 2.61.0

### Patch Changes

- Updated dependencies [45230e2]
  - @modern-js/utils@2.61.0
  - @modern-js/babel-preset@2.61.0

## 2.60.6

### Patch Changes

- 50a4dca: fix: support tools.htmlPlugin.minify false
- Updated dependencies [f29432a]
  - @modern-js/babel-preset@2.60.6
  - @modern-js/utils@2.60.6

## 2.60.5

### Patch Changes

- 0eb8b9d: feat(deps): bump html-webpack-plugin to support getCompilationHooks
  - @modern-js/babel-preset@2.60.5
  - @modern-js/utils@2.60.5

## 2.60.4

### Patch Changes

- e8bfebf: feat: add `html.outputStructure` and doc
  feat: 展示 `html.outputStructure` 并添加文档
- d7e932a: fix: `output.sourcemap` not work

  fix: `output.sourcemap` 不生效

  - @modern-js/babel-preset@2.60.4
  - @modern-js/utils@2.60.4

## 2.60.3

### Patch Changes

- d18f974: feat(deps): unpin Rsbuild patch version
- afa4880: feat(deps): bump rsbuild 1.0.11
- Updated dependencies [303331c]
  - @modern-js/utils@2.60.3
  - @modern-js/babel-preset@2.60.3

## 2.60.2

### Patch Changes

- ff24d56: feat(deps): bump rsbuild 1.0.6 & rspack 1.0.7
- 3a07a59: feat(deps): bump Rsbuild v1.0.7
- Updated dependencies [8a709bc]
  - @modern-js/utils@2.60.2
  - @modern-js/babel-preset@2.60.2

## 2.60.1

### Patch Changes

- 4cfe425: fix: html minify error when tools.htmlPlugin false
- edb1fea: feat: support config dev.liveReload
  - @modern-js/babel-preset@2.60.1
  - @modern-js/utils@2.60.1

## 2.60.0

### Patch Changes

- a20b0d2: feat: bump Rsbuild 1.0.x stable
- 4f19e98: chore: rename serviceWorker environment name to workerSSR
- 05f14fe: feat: add warn when transformLodash and transformImport for lodash library both exist

  feat: 同时使用 source.transformImport 和 performance.transformLodash 优化 lodash 导入时添加警告信息

  - @modern-js/babel-preset@2.60.0
  - @modern-js/utils@2.60.0

## 2.59.0

### Patch Changes

- a43813d: feat: support for security.sri when using Rspack
- 59ba402: feat(deps): bump Rsbuild 1.0.1-rc.3
- 0363aec: chore(deps): bump Rsbuild 1.0.1-rc.4
- d9a48a8: feat: bump Rsbuild 1.0-rc & Rspack 1.0.0
- 661b6d5: fix: remove lib-lodash from experience chunks
- afdca3e: fix: serviceWorker default config
- e2a79bf: fix: dev.setupMiddlewares not work

  fix: 修复 dev.setupMiddlewares 不生效的问题

  - @modern-js/utils@2.59.0
  - @modern-js/babel-preset@2.59.0

## 2.58.3

### Patch Changes

- @modern-js/babel-preset@2.58.3
- @modern-js/utils@2.58.3

## 2.58.2

### Patch Changes

- Updated dependencies [a1a9373]
  - @modern-js/utils@2.58.2
  - @modern-js/babel-preset@2.58.2

## 2.58.1

### Patch Changes

- bf8810a: fix: should not minify html when disableMinimize in webpack mode

  fix: webpack 模式下，当配置 disableMinimize 时不开启 html 压缩

  - @modern-js/utils@2.58.1
  - @modern-js/babel-preset@2.58.1

## 2.58.0

### Minor Changes

- 58f2868: feat: bump rsbuild 1.0.1-beta.9

### Patch Changes

- @modern-js/babel-preset@2.58.0
- @modern-js/utils@2.58.0

## 2.57.1

### Patch Changes

- @modern-js/babel-preset@2.57.1
- @modern-js/utils@2.57.1

## 2.57.0

### Patch Changes

- Updated dependencies [2515b00]
  - @modern-js/utils@2.57.0
  - @modern-js/babel-preset@2.57.0

## 2.56.2

### Patch Changes

- @modern-js/babel-preset@2.56.2
- @modern-js/utils@2.56.2

## 2.56.1

### Patch Changes

- 4c0486a: fix: match unexpected environment resources when artifact with the same name in different environments

  fix: 当存在同名产物时匹配到不符合预期的 environment 资源

  - @modern-js/prod-server@2.56.1
  - @modern-js/server@2.56.1
  - @modern-js/babel-preset@2.56.1
  - @modern-js/utils@2.56.1

## 2.56.0

### Minor Changes

- b912ca5: refactor: bump rsbuild 1.0.0-alpha and use Rsbuild environment config

### Patch Changes

- Updated dependencies [bedbbb3]
- Updated dependencies [53419a5]
- Updated dependencies [119b9e1]
- Updated dependencies [d1eb8dc]
  - @modern-js/prod-server@2.56.0
  - @modern-js/babel-preset@2.56.0
  - @modern-js/server@2.56.0
  - @modern-js/utils@2.56.0

## 2.55.0

### Patch Changes

- a0ac594: chore: decouple with rsbuild/shared
- Updated dependencies [35cddd7]
- Updated dependencies [bbcf55a]
  - @modern-js/prod-server@2.55.0
  - @modern-js/utils@2.55.0
  - @modern-js/server@2.55.0

## 2.54.6

### Patch Changes

- Updated dependencies [35e119a]
  - @modern-js/server@2.54.6
  - @modern-js/prod-server@2.54.6
  - @modern-js/utils@2.54.6

## 2.54.5

### Patch Changes

- Updated dependencies [5525a23]
  - @modern-js/prod-server@2.54.5
  - @modern-js/server@2.54.5
  - @modern-js/utils@2.54.5

## 2.54.4

### Patch Changes

- @modern-js/prod-server@2.54.4
- @modern-js/server@2.54.4
- @modern-js/utils@2.54.4

## 2.54.3

### Patch Changes

- Updated dependencies [b50d7ec]
- Updated dependencies [c5644c9]
  - @modern-js/prod-server@2.54.3
  - @modern-js/server@2.54.3
  - @modern-js/utils@2.54.3

## 2.54.2

### Patch Changes

- @modern-js/prod-server@2.54.2
- @modern-js/server@2.54.2
- @modern-js/utils@2.54.2

## 2.54.1

### Patch Changes

- @modern-js/prod-server@2.54.1
- @modern-js/server@2.54.1
- @modern-js/utils@2.54.1

## 2.54.0

### Minor Changes

- a8d8f0c: feat: support new server plugin & discard server plugin some hooks
  feat: 支持新 server plugin & 减少 server plugin 钩子

### Patch Changes

- da84b0a: chore(deps): bump rsbuild to 0.7.7
- Updated dependencies [15a090c]
- Updated dependencies [a8d8f0c]
- Updated dependencies [09798ac]
  - @modern-js/utils@2.54.0
  - @modern-js/prod-server@2.54.0
  - @modern-js/server@2.54.0

## 2.53.0

### Patch Changes

- @modern-js/prod-server@2.53.0
- @modern-js/server@2.53.0
- @modern-js/utils@2.53.0

## 2.52.0

### Patch Changes

- b520609: chore(deps): bump Rsbuild v0.7.3

  chore(deps): 升级 Rsbuild v0.7.3

  - @modern-js/prod-server@2.52.0
  - @modern-js/server@2.52.0
  - @modern-js/utils@2.52.0

## 2.51.0

### Minor Changes

- e8d41fe: feat: bump rsbuild to 0.7.x and use CssExtractRspackPlugin to extract CSS

### Patch Changes

- @modern-js/prod-server@2.51.0
- @modern-js/server@2.51.0
- @modern-js/utils@2.51.0

## 2.50.0

### Patch Changes

- @modern-js/prod-server@2.50.0
- @modern-js/server@2.50.0
- @modern-js/utils@2.50.0

## 2.49.4

### Patch Changes

- Updated dependencies [6e12e9f]
  - @modern-js/prod-server@2.49.4
  - @modern-js/server@2.49.4
  - @modern-js/utils@2.49.4

## 2.49.3

### Patch Changes

- 496703a: fix: uni-builder should depedency prod-server correctly
  fix: uni-builder 需要正确依赖 prod-server
- 3114955: chore(uni-builder): use rspack-manifest-plugin stable version
- Updated dependencies [72b864d]
  - @modern-js/server@2.49.3
  - @modern-js/prod-server@2.49.3
  - @modern-js/utils@2.49.3

## 2.49.2

### Patch Changes

- @modern-js/server@2.49.2
- @modern-js/utils@2.49.2

## 2.49.1

### Patch Changes

- bf82b23: chore(uni-builder): reuse rspack-manifest-plugin in webpack mode

  chore(uni-builder): 在 webpack 模式下复用 rspack-manifest-plugin

- b70ea93: chore(deps): bump rsbuild to 0.6.6
- 6d5203e: feat: support dev.client configuration

  feat: 支持 dev.client 配置项

- Updated dependencies [b89879e]
  - @modern-js/server@2.49.1
  - @modern-js/utils@2.49.1

## 2.49.0

### Minor Changes

- e8c8c5d: refactor: refactor server
  refactor: 重构 server

### Patch Changes

- e891617: fix(uni-builder): modernjs should extend "ua" type in output.polyfill
- 772d1f6: chore(deps): bump rsbuild to [0.6.x](https://github.com/web-infra-dev/rsbuild/releases/tag/v0.6.0)

  chore(deps): 升级 rsbuild 到 [0.6.x](https://github.com/web-infra-dev/rsbuild/releases/tag/v0.6.0)

- Updated dependencies [e8c8c5d]
- Updated dependencies [805e021]
  - @modern-js/server@2.49.0
  - @modern-js/utils@2.49.0

## 2.48.6

### Patch Changes

- 06ed962: chore(deps): bump rsbuild to [0.6.1](https://github.com/web-infra-dev/rsbuild/releases/tag/v0.6.1)

  chore(deps): 升级 rsbuild 到 [0.6.1](https://github.com/web-infra-dev/rsbuild/releases/tag/v0.6.1)

  - @modern-js/server@2.48.6
  - @modern-js/utils@2.48.6

## 2.48.5

### Patch Changes

- Updated dependencies [4ca9f4c]
  - @modern-js/utils@2.48.5
  - @modern-js/server@2.48.5

## 2.48.4

### Patch Changes

- Updated dependencies [7d2d433]
  - @modern-js/utils@2.48.4
  - @modern-js/server@2.48.4

## 2.48.3

### Patch Changes

- 879f90b: chore(deps): bump rsbuild 0.5.x

  chore(deps): 升级 rsbuild 到 0.5.x

- 18e6249: chore(server): set devServer.compress config value in app-tools

  chore(server): 在 app-tools 中设置 ssr 场景下 devServer compress 配置的值

- Updated dependencies [18e6249]
  - @modern-js/server@2.48.3
  - @modern-js/utils@2.48.3

## 2.48.2

### Patch Changes

- 9e7115f: feat(server): support modify Rsbuild server config in Rsbuild modifyRsbuildConfig hook

  feat(server): 支持在 Rsbuild modifyRsbuildConfig hook 中修改 Rsbuild server 相关配置

- Updated dependencies [9e7115f]
  - @modern-js/server@2.48.2
  - @modern-js/utils@2.48.2

## 2.48.1

### Patch Changes

- 9835dbf: feat(uni-builder): bump rsbuild 0.4.11 and support modify rspack builtin:swc-loadder config by tools.swc

  feat(uni-builder): rsbuild 版本升级到 0.4.11，并支持通过 tools.swc 修改 rspack builtin:swc-loadder 配置

- 77209fe: fix(uni-builder): allow tools.postcss to override the plugins

  fix(uni-builder): 允许通过 tools.postcss 覆盖内置 plugins

- fc93013: fix(uni-builder): missing postcss peer dependency

  fix(uni-builder): 缺少 postcss peer dependency

- 788b3be: fix(uni-builder): should not apply babel-loader in modern.js basic app when use rspack build

  fix(uni-builder): 在 modern.js 基础 demo 中使用 rspack 构建时不应该用到 babel-loader

- 0d0a886: fix(uni-builder): html.templateParametersByEntries should merge with default value

  fix(uni-builder): html.templateParametersByEntries 返回值应与默认值合并

- 02060c5: fix(uni-builder): splitChunks.overrides not effective for inner cacheGroups

  fix(uni-builder): splitChunks.overrides 配置项对内置 cacheGroups 无效

- Updated dependencies [8942b90]
- Updated dependencies [24b2ec1]
- Updated dependencies [ce426f7]
  - @modern-js/utils@2.48.1
  - @modern-js/server@2.48.1

## 2.48.0

### Patch Changes

- ecaf916: feat(deps): bump Rsbuild v0.4.8

  feat(deps): 升级 Rsbuild v0.4.8

- Updated dependencies [0b44ddb]
- Updated dependencies [c323a23]
  - @modern-js/prod-server@2.48.0
  - @modern-js/utils@2.48.0
  - @modern-js/server@2.48.0

## 2.47.1

### Patch Changes

- @modern-js/prod-server@2.47.1
- @modern-js/server@2.47.1
- @modern-js/utils@2.47.1

## 2.47.0

### Patch Changes

- 0448ebd: fix(uni-builder): deepmerge cause plugin apply undefined

  fix(uni-builder): deepmerge 导致 webpack apply 方法丢失

- eec5792: fix(uni-builder): apply babel preset-react when using ts-loader

  fix(uni-builder): 使用 ts-loader 时开启 babel preset-react

- b79abcf: fix(uni-builder): styled-components not works when use webpack swc-plugin

  fix(uni-builder): 修复在使用 webpack swc 插件时 styled-components 不生效的问题

- 244745f: fix(uni-builder): repeatedly insert babel plugin when using tsLoader in some edge case

  fix(uni-builder): 修复在一些边界场景下使用 tsLoader 时会重复添加 babel plugin 的问题

- fd2d496: chore(deps): bump rsbuild 0.4.3

  chore(deps): 升级 rsbuild 到 0.4.3

- ed13533: fix(uni-builder): missing css sourcemap when dev

  fix(uni-builder): dev 构建时缺失 css sourcemap

- b481d30: chore(uni-builder): set babel-post plugin order to 'post'

  chore(uni-builder): 将 babel-post 顺序调整为 'post'

- Updated dependencies [b68c12a]
- Updated dependencies [a5386ab]
- Updated dependencies [a9a3626]
- Updated dependencies [01b75e6]
  - @modern-js/prod-server@2.47.0
  - @modern-js/utils@2.47.0
  - @modern-js/server@2.47.0

## 2.46.1

### Patch Changes

- 26cdc77: fix(uni-builder): should print https url when enable dev.https

  fix(uni-builder): 应该打印 https url 当开启 dev.https 时

- 875d5dd: fix(uni-builder): tools.devServer client options not works

  fix(uni-builder): 修复 tools.devServer client 配置项不生效问题

- 1e81b5a: fix(uni-builder): disable default publicDir

  fix(uni-builder): 默认禁用 publicDir

  - @modern-js/prod-server@2.46.1
  - @modern-js/server@2.46.1
  - @modern-js/utils@2.46.1

## 2.46.0

### Minor Changes

- 4699e22: feat: bump Rsbuild 0.3.3 and Rspack 0.5.0

  feat: 升级 Rsbuild 0.3.3 和 Rspack 0.5.0

### Patch Changes

- f6b0e59: feat(uni-builder): support passing source build options

  feat(uni-builder): 支持传入 source build 配置项

- cac5e16: fix(uni-builder): make the plugins type looser to avoid type mismatch

  fix(uni-builder): 使用更松散的 plugins 类型来避免 type 不匹配的问题

- 4699e22: chore: explicitly declare Node version of babel target

  chore: 显式声明 babel 的目标 Node 版本

- Updated dependencies [091c7c2]
- Updated dependencies [d833015]
- Updated dependencies [46e6d56]
- Updated dependencies [494b290]
  - @modern-js/prod-server@2.46.0
  - @modern-js/server@2.46.0
  - @modern-js/utils@2.46.0

## 2.45.0

### Patch Changes

- 783dd96: chore(deps): bump rsbuild to 0.2.15

  chore(deps): 升级 rsbuild 到 0.2.15

- Updated dependencies [f50ad3e]
  - @modern-js/prod-server@2.45.0
  - @modern-js/server@2.45.0
  - @modern-js/utils@2.45.0

## 2.44.0

### Patch Changes

- bfe1347: chore(deps): bump rsbuild to 0.2.8 and use html-webpack-plugin in uni-builder webpack mode

  chore(deps): 升级 rsbuild 到 0.2.8，在 uni-builder webpack 模式下使用 html-webpack-plugin

- Updated dependencies [0ed968c]
- Updated dependencies [2b41e70]
- Updated dependencies [56d7f9a]
  - @modern-js/prod-server@2.44.0
  - @modern-js/server@2.44.0
  - @modern-js/utils@2.44.0

## 2.43.0

### Patch Changes

- 3067256: chore: bump rsbuild to 0.2.7

  chore: 升级 rsbuild 到 0.2.7

- 03a3196: feat(uni-builder): add unified builder for Modern.js

  feat(uni-builder): 添加从原 modern.js builder 到 Rsbuild 的转换层

- 66fca4e: feat(uni-builder): integrate modern server into startDevServer

  feat(uni-builder): 将 modern server 集成到 startDevServer 中

- Updated dependencies [9e749d8]
- Updated dependencies [d959200]
- Updated dependencies [acd3861]
- Updated dependencies [5782aa3]
  - @modern-js/server@2.43.0
  - @modern-js/prod-server@2.43.0
  - @modern-js/utils@2.43.0
