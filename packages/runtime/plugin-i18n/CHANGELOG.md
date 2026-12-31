# @modern-js/plugin-i18n

## 3.20.0

### Patch Changes

- @modern-js/server-core@3.20.0
- @modern-js/server-runtime@3.20.0
- @modern-js/plugin@3.20.0
- @modern-js/runtime-utils@3.20.0
- @modern-js/types@3.20.0
- @modern-js/utils@3.20.0

## 3.19.0

### Patch Changes

- 41aab84: fix(i18n): let CSR and SSR applications update the language cookie on language switches so subsequent redirects honor the selection

  fix(i18n): 修复 CSR 和 SSR 应用切换语言后无法更新语言 Cookie，导致再次访问时重定向到旧语言的问题

- 15937a4: fix(plugin-i18n): require i18next 26.3.4 or later when using the optional i18next integration

  fix(plugin-i18n): 使用可选的 i18next 集成时，要求 i18next 版本为 26.3.4 或更高

- 0460313: fix(runtime): accept React 18.0 and later in peer dependencies again

  fix(runtime): peerDependencies 重新支持 React 18.0 及以上版本

- Updated dependencies [fc27b4a]
- Updated dependencies [66e99ab]
- Updated dependencies [0460313]
- Updated dependencies [6b4195d]
- Updated dependencies [576f4f8]
  - @modern-js/runtime-utils@3.19.0
  - @modern-js/plugin@3.19.0
  - @modern-js/utils@3.19.0
  - @modern-js/server-core@3.19.0
  - @modern-js/server-runtime@3.19.0
  - @modern-js/types@3.19.0

## 3.18.0

### Patch Changes

- 7f187c6: fix: provide @rspack/core in app-tools for builder plugins and align @swc/helpers with Rsbuild across packages

  fix: 在 app-tools 中为构建插件提供 @rspack/core，并将各包的 @swc/helpers 依赖范围与 Rsbuild 对齐

- Updated dependencies [7f187c6]
- Updated dependencies [bbf4a8a]
- Updated dependencies [c41cdee]
- Updated dependencies [3f36fb1]
- Updated dependencies [fc0cd34]
  - @modern-js/plugin@3.18.0
  - @modern-js/runtime-utils@3.18.0
  - @modern-js/server-core@3.18.0
  - @modern-js/server-runtime@3.18.0
  - @modern-js/utils@3.18.0
  - @modern-js/types@3.18.0

## 3.17.0

### Patch Changes

- Updated dependencies [d4aa1e0]
- Updated dependencies [626f9f8]
- Updated dependencies [2b3359b]
- Updated dependencies [2b3359b]
- Updated dependencies [2b3359b]
- Updated dependencies [2be0440]
  - @modern-js/runtime-utils@3.17.0
  - @modern-js/utils@3.17.0
  - @modern-js/server-core@3.17.0
  - @modern-js/server-runtime@3.17.0
  - @modern-js/plugin@3.17.0
  - @modern-js/types@3.17.0

## 3.16.1

### Patch Changes

- Updated dependencies [da347ba]
  - @modern-js/server-core@3.16.1
  - @modern-js/server-runtime@3.16.1
  - @modern-js/plugin@3.16.1
  - @modern-js/runtime-utils@3.16.1
  - @modern-js/types@3.16.1
  - @modern-js/utils@3.16.1

## 3.16.0

### Patch Changes

- Updated dependencies [ee495ab]
- Updated dependencies [2d231e6]
- Updated dependencies [2d231e6]
- Updated dependencies [a5c80e8]
- Updated dependencies [2d231e6]
  - @modern-js/utils@3.16.0
  - @modern-js/plugin@3.16.0
  - @modern-js/server-core@3.16.0
  - @modern-js/runtime-utils@3.16.0
  - @modern-js/server-runtime@3.16.0
  - @modern-js/types@3.16.0

## 3.15.0

### Patch Changes

- Updated dependencies [6b9a177]
  - @modern-js/server-core@3.15.0
  - @modern-js/server-runtime@3.15.0
  - @modern-js/plugin@3.15.0
  - @modern-js/runtime-utils@3.15.0
  - @modern-js/types@3.15.0
  - @modern-js/utils@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [3fb216e]
- Updated dependencies [6b8fe32]
  - @modern-js/plugin@3.14.0
  - @modern-js/utils@3.14.0
  - @modern-js/types@3.14.0
  - @modern-js/server-core@3.14.0
  - @modern-js/runtime-utils@3.14.0
  - @modern-js/server-runtime@3.14.0

## 3.13.0

### Patch Changes

- Updated dependencies [e950060]
- Updated dependencies [2d22b2c]
  - @modern-js/plugin@3.13.0
  - @modern-js/utils@3.13.0
  - @modern-js/server-core@3.13.0
  - @modern-js/runtime-utils@3.13.0
  - @modern-js/server-runtime@3.13.0
  - @modern-js/types@3.13.0

## 3.12.0

### Patch Changes

- Updated dependencies [b35f295]
- Updated dependencies [67fc367]
- Updated dependencies [d378801]
- Updated dependencies [8bb2f02]
  - @modern-js/utils@3.12.0
  - @modern-js/types@3.12.0
  - @modern-js/server-core@3.12.0
  - @modern-js/plugin@3.12.0
  - @modern-js/runtime-utils@3.12.0
  - @modern-js/server-runtime@3.12.0

## 3.11.3

### Patch Changes

- 75631e4: fix(plugin-i18n): bundle the runtime's react-i18next import eagerly so it no longer adds an async chunk request before the first render.

  fix(plugin-i18n): 运行时对 react-i18next 的动态引入改为打进当前 chunk，首屏渲染前不再多请求一个异步 chunk。

- 6e86aac: fix(plugin-i18n): register react-i18next once per i18n instance so server requests no longer grow its plugin list.

  fix(plugin-i18n): 每个 i18n 实例只注册一次 react-i18next，避免服务端每个请求都让插件列表变长。

- Updated dependencies [4d498bb]
  - @modern-js/plugin@3.11.3
  - @modern-js/server-core@3.11.3
  - @modern-js/server-runtime@3.11.3
  - @modern-js/runtime-utils@3.11.3
  - @modern-js/types@3.11.3
  - @modern-js/utils@3.11.3

## 3.11.2

### Patch Changes

- @modern-js/server-core@3.11.2
- @modern-js/server-runtime@3.11.2
- @modern-js/plugin@3.11.2
- @modern-js/runtime-utils@3.11.2
- @modern-js/types@3.11.2
- @modern-js/utils@3.11.2

## 3.11.1

### Patch Changes

- Updated dependencies [fc6ee73]
- Updated dependencies [b11c3cd]
  - @modern-js/plugin@3.11.1
  - @modern-js/server-core@3.11.1
  - @modern-js/types@3.11.1
  - @modern-js/server-runtime@3.11.1
  - @modern-js/runtime-utils@3.11.1
  - @modern-js/utils@3.11.1

## 3.11.0

### Patch Changes

- Updated dependencies [6a50ea0]
  - @modern-js/runtime-utils@3.11.0
  - @modern-js/server-core@3.11.0
  - @modern-js/server-runtime@3.11.0
  - @modern-js/plugin@3.11.0
  - @modern-js/types@3.11.0
  - @modern-js/utils@3.11.0

## 3.10.4

### Patch Changes

- @modern-js/server-core@3.10.4
- @modern-js/server-runtime@3.10.4
- @modern-js/plugin@3.10.4
- @modern-js/runtime-utils@3.10.4
- @modern-js/types@3.10.4
- @modern-js/utils@3.10.4

## 3.10.3

### Patch Changes

- Updated dependencies [52b4a4e]
  - @modern-js/server-core@3.10.3
  - @modern-js/server-runtime@3.10.3
  - @modern-js/plugin@3.10.3
  - @modern-js/runtime-utils@3.10.3
  - @modern-js/types@3.10.3
  - @modern-js/utils@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies [76c675d]
- Updated dependencies [2f314e5]
- Updated dependencies [b1c1018]
- Updated dependencies [23587d0]
- Updated dependencies [3b42ce4]
- Updated dependencies [6a891f0]
  - @modern-js/runtime-utils@3.10.2
  - @modern-js/server-core@3.10.2
  - @modern-js/plugin@3.10.2
  - @modern-js/server-runtime@3.10.2
  - @modern-js/types@3.10.2
  - @modern-js/utils@3.10.2
