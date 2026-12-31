# @modern-js/mcp-apps

## 3.20.0

## 3.19.0

## 3.18.0

## 3.17.0

### Patch Changes

- 846f371: fix(mcp-apps): display tool error text and support custom error views for local and federated cards

  fix(mcp-apps): 展示工具失败文本并支持本地及联邦卡片自定义错误视图

- 1200231: fix(mcp-apps): resolve public UI resource origins from sanitized forwarded hosts without extending the MCP Origin allowlist

  fix(mcp-apps): 从已清理的转发主机头还原 UI 资源公开地址，同时保持 MCP Origin 允许范围不变

- c3d9202: fix(mcp-apps): automatically include the standard skills directory and supporting files in plugin packages

  fix(mcp-apps): 自动将标准 skills 目录及配套文件包含在插件包中

## 3.16.1

## 3.16.0

### Minor Changes

- 8eb9452: feat(mcp-apps): use hash-free component entry names with collision validation and existing server.routes configuration.

  feat(mcp-apps): 移除组件入口名中的 hash，增加命名冲突校验并复用现有 server.routes 配置。

### Patch Changes

- 6f0a3f7: fix(mcp-apps): generate a short project-local stdio launcher and resolve development server discovery beside it

  fix(mcp-apps): 生成项目内的短路径 stdio 启动脚本，并从脚本同目录读取开发服务地址

- a5c80e8: chore(deps): upgrade @rsbuild/core to 2.3.9, which includes Rspack 2.3.7

  chore(deps): 将 @rsbuild/core 升级至 2.3.9，包含 Rspack 2.3.7

## 3.15.0

## 3.14.0

### Minor Changes

- 5c9fed9: Support URL delivery through existing application entries and standalone component views, preserve native resource metadata, and package production plugins with HTTP MCP connections. Define tools in MCP server code instead of view configuration and manifests.

### Patch Changes

- 3fb216e: Upgrade @rsbuild/core to 2.3.4.

  将 @rsbuild/core 升级至 2.3.4。

- 5c9fed9: feat(mcp-apps): require per-view opt-in for card HTTP pages

  feat(mcp-apps): 支持按视图显式开启卡片 HTTP 页面，默认仅提供 MCP 资源

- 5c9fed9: Replace host-specific plugin resource copying with explicit plugin.resources paths and ignore entry connection callbacks after teardown.

  Allow applications to disable automatic entry handshakes and explicitly connect or retry through connectEntryMcpApp.

  Use the emitted bundler public path for deployment resource CSP and validate resource selections before registration.

- 5c9fed9: feat(mcp-apps): resolve plugin MCP endpoints from an application origin and BFF prefix

  feat(mcp-apps): 支持通过应用域名和 BFF 前缀生成插件 MCP 地址

- 5c9fed9: feat(mcp-apps): expose resolved page URLs for application entries and UI views

  feat(mcp-apps): 支持通过解析后的视图 URL 引用应用入口和 UI 页面

## 3.13.0

### Minor Changes

- 5db5d67: Add an `inline` option to `mcpAppsPlugin` for building self-contained local cards. Set `inline: 'dev'` to rebuild cards on edits and use the printed `modern-mcp-stdio` connector to debug them through the running HTTP dev server. The connector discovers the current port and forwards MCP routing headers so requests reach the application's middleware. Enable this workflow in the Todo example and document it in the project template.

### Patch Changes

- e950060: Upgrade @rsbuild/core to 2.3.3.

  将 @rsbuild/core 升级至 2.3.3。

## 3.12.0

## 3.11.3

### Patch Changes

- 4d498bb: Upgrade @rsbuild/core to 2.3.2, which includes Rspack 2.3.2.

  将 @rsbuild/core 升级至 2.3.2，其中包含 Rspack 2.3.2。

## 3.11.2

### Patch Changes

- 2d8d502: feat(mcp-apps): reference deployed MF remotes in mcp-views.json with a top-level or per-view `remote` manifest URL, so republishing the card project needs no MCP server rebuild

## 3.11.1

### Patch Changes

- fc6ee73: Upgrade @rsbuild/core to 2.3.1.

  将 @rsbuild/core 升级至 2.3.1。

- f74d24d: fix(mcp-apps): align the server-runtime peer dependency with the current workspace version.

  fix(mcp-apps): 将 server-runtime peer 依赖对齐到当前工作区版本。

- 7e376d0: fix(mcp-apps): remove the default loading placeholder in createMcpView
- 1391159: fix(mcp-apps): synchronize the server-runtime peer dependency with the workspace version after the 3.10.4 release.

  fix(mcp-apps)：将 server-runtime 的 peer 依赖同步到 3.10.4 发布后的工作区版本。

## 3.11.0

### Minor Changes

- 712e1b6: Add MCP Apps support in a single `@modern-js/mcp-apps` package with build plugin, server plugin, BFF and Fetch adapters, React and Module Federation views, manifest-based UI resource registration, and an `mcp-apps` project template.

  新增 MCP Apps 支持，由单一的 `@modern-js/mcp-apps` 包提供构建插件、服务端插件、BFF 和 Fetch 适配器、React 和 Module Federation 视图、基于清单的 UI 资源注册，以及 `mcp-apps` 项目模板。
