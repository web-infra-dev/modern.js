# 用 Modern.js MCP Apps 和 OpenUI 分析 Rsdoctor 报告

把一个 `rsdoctor-data.json` 直链交给支持 MCP Apps 的宿主。模型从 Agent CLI 的分析摘要中挑选证据，生成 OpenUI DSL。卡片通过示例应用的 BFF 获取报告，各组件在浏览器中共享解析后的数据。点击产物查看模块时无需重新调用模型。

## 启动

这个示例依赖本仓库的 `@modern-js/mcp-apps/openui` 入口。在 Modern.js 仓库根目录执行以下命令。

```bash
pnpm install
pnpm --filter @examples/mcp-apps-rsdoctor build
pnpm --filter @examples/mcp-apps-rsdoctor serve
```

如果安装时禁用了脚本，先执行 `pnpm --filter '@examples/mcp-apps-rsdoctor^...' run build` 构建工作区依赖。示例用 Rsdoctor 的 brief 模式分析自己的生产构建，把完整报告保存在本地 `.rsdoctor/`。构建时会对大于 300 KiB 的单个 JS 产物发出预算告警。[示例 JSON](http://127.0.0.1:8090/api/rsdoctor-data.json) 仅保留演示用字段。用 `PORT` 更换服务端口。

- 在[浏览器预览](http://127.0.0.1:8090/)粘贴自己的 JSON 直链。预览通过 MCP Client 调用服务，用可编辑的示例 DSL 模拟模型编排。打开「OpenUI DSL」可查看模型看到的摘要、组件规范并修改布局。
- 在宿主添加 Streamable HTTP 地址 `http://127.0.0.1:8090/api/mcp`。跨设备时，将 MCP 地址和示例 JSON 地址中的 `127.0.0.1` 一起换成宿主和浏览器可访问的 IP 或域名。宿主需要支持内联 MCP Apps 资源，并允许卡片访问 MCP 服务所在的域名。纯文本客户端能查看分析摘要和规范。

```json
{
  "mcpServers": {
    "rsdoctor": {
      "type": "http",
      "url": "http://127.0.0.1:8090/api/mcp"
    }
  }
}
```

如果宿主只接受 stdio，把命令设为 `pnpm`，工作目录设为仓库根目录，参数设为以下数组。HTTP 服务需要保持运行。

```json
[
  "--filter",
  "@examples/mcp-apps-rsdoctor",
  "exec",
  "modern-mcp-stdio",
  "--url",
  "http://127.0.0.1:8090/api/mcp"
]
```

通过 ngrok 连接时，运行 `ngrok http 8090`。在宿主选择服务器 URL，填写 `https://<你的域名>/api/mcp`，身份验证选择「无」。根路径是预览页。示例 JSON 地址也要改成同一个 HTTPS 域名下的 `/api/rsdoctor-data.json`。对于 ngrok 免费开发域名，卡片访问 BFF 时会带上 [ngrok 的浏览器提示页控制请求头](https://ngrok.com/docs/pricing-limits/free-plan-limits)，BFF 处理相应的 CORS 预检。

在宿主中尝试以下问题，把示例地址替换为实际报告地址。

> 用 Rsdoctor 分析 http://127.0.0.1:8090/api/rsdoctor-data.json，这个项目构建有什么问题？区分实际告警和排查线索，只展示有证据的面板。

> 同一份报告，初始 JS 里哪个文件最大？只看初始 JS 和模块构成，允许我切换文件。

## 数据如何流动

1. [业务工具](./api/lambda/mcp.ts) `analyze_build({ dataUrl })` 在服务端下载报告。[分析逻辑](./api/server/analyze.ts) 使用 `@rsdoctor/agent-cli` 的进程内执行器运行 `build_summary` 和 `errors_list`，在数据规模允许时用 `bundle_optimize` 找出大 chunk 和相似包。工具补充 JS 与依赖排名，只返回有限的摘要、告警示例和可用分区。单次构建无法证明性能回退。
2. 框架的 [createOpenUITools](../../src/openui/index.ts) 基于[组件定义](./shared/catalog.ts)生成 `get_openui_spec`，注册 `render_ui` 并校验静态 DSL。宿主模型根据用户问题和摘要选择布局，传入相同的 `dataUrl`。例如下面的调用只展示初始 JS 和关联模块。
3. [React 卡片](./src/report/Diagnosis.tsx)收到的 `structuredContent` 只有 `dataUrl` 和 `ui`。[ReportProvider](./src/report/ReportProvider.tsx) 将 `{ dataUrl }` 作为 JSON 请求体发送给 [`POST /api/report`](./api/lambda/report.ts)。这个 HTTP 接口独立于 MCP 工具，在服务端校验地址并流式转发外部 JSON。报告明细不进入模型上下文。
4. [浏览器读取逻辑](./src/report/data.ts)解析 JSON，按需索引各分区。同一张卡片切换文件和布局复用缓存。更换 URL 或销毁卡片后释放缓存，不同卡片各自加载。

```json
{
  "dataUrl": "http://127.0.0.1:8090/api/rsdoctor-data.json",
  "ui": "root = Report(\"初始 JS 分析\", [Split(Assets(), Modules())], \"initial\")"
}
```

## 使用自己的报告

在 Rsdoctor 2 的插件配置里启用 JSON 输出，参考[示例配置](./modern.config.ts)。

```ts
new RsdoctorRspackPlugin({
  output: {
    mode: 'brief',
    options: { type: ['json'] },
    reportCodeType: 'noCode',
  },
});
```

- 提供单个编译器的 `rsdoctor-data.json` 的 HTTP(S) 直链。数据须内嵌在 `data` 中。不会跟随 `series` 中的文件路径。建议每次构建使用独立 URL，避免分析和渲染看到不同版本。
- 对于外部报告，`analyze_build` 和 `POST /api/report` 各下载一次。服务端无报告缓存。每次下载上限 128 MiB，超时 30 秒。建议报告源返回 `application/json`。签名链接需在两次请求时都有效，完整 URL 会出现在工具参数中。
- 宿主在发现卡片时读取 [CSP 连接域名](https://developers.openai.com/plugins/reference)。[MCP 服务](./api/lambda/mcp.ts) 只声明自身来源，并将 BFF 地址写入内联卡片。BFF 允许沙箱跨域访问，外部报告源无需开放 CORS，也无需预先配置报告域名。从旧版升级后，请在宿主中刷新工具和卡片资源。
- BFF 只向报告源发送 GET，不转发用户的 Cookie 或认证头。完整报告可能包含源码、环境信息和构建配置。Agent CLI 读取私有临时目录里的分析输入，调用结束后删除。示例服务未启用鉴权，任何能访问服务的客户端都能调用转发接口。请在可信环境使用，公开部署时应在网关限制访问。
- [下载器](./api/server/source.ts) 默认拒绝服务端向保留网段和私网请求报告，重定向也会检查。如报告位于可信内网，启动时用 `RSDOCTOR_TRUSTED_ORIGINS=https://reports.example.com,https://cdn.example.com` 明确列出来源。若本机 VPN 将公网域名映射到 198.18.0.0/15，可在信任代理的前提下设置 `RSDOCTOR_PROXY_DNS=1` 允许这类 HTTPS 域名的默认端口。
- JS 统计原始字节，按关联 chunk 的 `initial` 区分初始和异步。模块和依赖用 `parsedSize`，多版本统计仅包含体积大于零的记录。模块按关联 chunk 排名，跳过拼接模块的聚合记录。压缩属于子阶段，不重复计入总耗时。
