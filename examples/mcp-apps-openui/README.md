# Pulse · 研发效能分析

在同一个 Modern.js MCP App 里，用不同的 OpenUI Lang 组合 8 个 React 组件。示例包含 `storefront-web` 的 14 次模拟构建，所有数据和日志都在本地，无需 CI 账号或模型密钥。

## 本地预览

在仓库根目录运行 `pnpm install`，然后进入本目录运行 `pnpm dev`。也可以将本目录单独复制出来安装运行。默认打开 [http://localhost:8089](http://localhost:8089)。

1. 在「构建诊断」中点击趋势图上的 06/19，查看 #1293 的编译耗时和缓存命中率。展开构建编号读取模拟日志，对比 #1292 和 #1293 的缓存键。
2. 切换到「首屏性能」和「产物分析」，检查 #1290 引入图表库时 LCP 和首屏 JS 的变化。时间上的相关性只能作为排查线索。
3. 打开「编辑 DSL」，用下面的代码替换原有内容，点击「渲染报告」。点击任一曲线上的日期，两张图与对比表会同步切换构建。尝试删除 `changes` 区块或换一组指标。

```text
root = Report("缓存与编译", [charts, stats, changes])
charts = Split(Trend("cache"), Trend("compile"))
stats = Compare(["cache", "compile", "bundle"])
changes = Changes("cache")
```

浏览器预览用官方 MCP Client 调用本地服务，直接复用卡片的 React 渲染器。三个标签提供可编辑的示例 DSL，不调用模型。点击「组件规范」可以查看服务端实际返回的组件签名和示例。

## 交给宿主模型组合界面

在支持 MCP Apps 的宿主上配置 Streamable HTTP 地址 `http://localhost:8089/api/mcp`。如果宿主只支持本机 stdio，保持开发服务运行并复制终端输出的连接器配置。远程宿主需要能访问部署后的 MCP 地址。

可以向宿主提问：

> 用 Pulse 分析最近 14 次构建。找出缓存命中率下降最多的那次，对比前后两次日志。在同一张 OpenUI 卡片中并排显示缓存和编译耗时趋势，下方列出构建记录。

| 工具                          | 用途                                                             |
| ----------------------------- | ---------------------------------------------------------------- |
| `get_openui_spec()`           | 读取从组件库生成的签名、组件说明、指标单位和 DSL 示例            |
| `get_build_history()`         | 查询逐次提交、阶段耗时、缓存命中率、LCP 和首屏 JS 构成           |
| `get_build_log({ id: 1293 })` | 查看单次构建的模拟日志。卡片内展开记录也会调用该工具             |
| `render_ui({ ui })`           | 校验宿主模型生成的 DSL，并把报告和构建数据交给 `ui://app/report` |

模型根据工具结果选择组件和排列方式。服务端没有模型，也不根据关键词选择模板。若宿主只返回文字，可明确要求先查规范和数据，再把 DSL 传入 `render_ui`。展示卡片需要宿主支持 MCP Apps，查看日志还需宿主支持卡片调用服务端工具。

## 实现边界

- [组件契约](./shared/catalog.ts)用 Zod 和 OpenUI 定义组件名、说明和参数。服务端用 `toSpec()` 生成签名，客户端在 [Report.tsx](./src/openui/Report.tsx) 绑定 React 实现。
- [MCP 服务](./api/lambda/mcp.ts) 使用现有 BFF、MCP SDK 和 `registerUiResources`。只接受最长 4096 字符的静态组件描述，校验组件树和指标名。示例没有向 DSL 暴露 Query、Mutation 或任意工具调用。
- [模拟构建记录](./api/server/builds.ts)提供数值。模型可生成标题和分析文字，图表和表格只使用服务端数据。选中构建通过 React 状态联动，读取日志通过 `mcpApp.callServerTool` 完成。
- [mcp-views.json](./mcp-views.json) 只注册一个报告视图。使用 `inline: true` 构建自包含卡片。运行 `pnpm typecheck` 检查类型，`pnpm build` 后使用 `pnpm serve` 验证生产版本。
