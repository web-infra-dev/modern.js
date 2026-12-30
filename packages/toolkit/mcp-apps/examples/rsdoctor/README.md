# 用 Modern.js MCP Apps 和 OpenUI 分析 Rsdoctor 报告

把一份 Rsdoctor 报告交给支持 MCP Apps 的宿主。模型先查看构建证据，再选择值得展示的面板。卡片可以单独查明细，点击文件后无需重新调用模型。

## 启动

这个示例依赖本仓库的 `@modern-js/mcp-apps/openui` 入口。在 Modern.js 仓库根目录执行以下命令。

```bash
pnpm install
pnpm --filter @examples/mcp-apps-rsdoctor build
pnpm --filter @examples/mcp-apps-rsdoctor serve
```

如果安装时禁用了脚本，先执行 `pnpm --filter '@examples/mcp-apps-rsdoctor^...' run build` 构建工作区依赖。示例生产构建会将自身的 Rsdoctor normal 报告写入本地 `.rsdoctor/`。使用 `rsdoctor://sample` 可立即验证，无需模型密钥或额外上传。指定 `PORT` 可以更换服务端口。

- [浏览器预览](http://127.0.0.1:8090/)接受直接的 manifest URL 或含 `?manifest=` 的 Rsdoctor 分享链接。预览通过 MCP Client 调用服务，用可编辑的 DSL 示例模拟宿主选择。打开「OpenUI DSL」可查看模型能看到的摘要、组件规范并修改布局。
- 在宿主添加 Streamable HTTP 地址 `http://127.0.0.1:8090/api/mcp`。跨设备连接时，把预览和 MCP 地址中的 `127.0.0.1` 换成宿主能访问的服务器 IP 或域名。宿主需支持 MCP Apps 的内联资源、卡片调用工具及转发工具结果的 `_meta`。只支持文本的客户端可查看摘要和规范。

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

在宿主中尝试以下问题，把示例地址替换为实际报告地址。

> 用 Rsdoctor 分析 rsdoctor://sample，这个项目构建有什么问题？区分实际告警和排查线索，只展示有证据的面板。

> 同一份报告，初始 JS 里哪个文件最大？只看初始 JS 和模块构成，允许我切换文件。

## 数据如何流动

1. [业务工具](./api/lambda/mcp.ts) `analyze_build({manifestUrl})` 加载规则告警、产物、依赖和耗时，向模型返回有限的排名、计数和可用分区。单次构建只能提供排查线索。
2. Modern.js 的 [createOpenUITools](../../src/openui/index.ts) 从[组件定义](./shared/catalog.ts)生成 `get_openui_spec`，注册 `render_ui` 并校验静态 DSL。由宿主模型决定组件组合。下面是一次可能的工具调用。
3. [React 卡片](./src/report/Diagnosis.tsx) 根据 DSL 渲染。[ManifestProvider](./src/report/ManifestProvider.tsx) 让同一张卡片内的组件共享请求。组件通过仅对 App 可见的 `read_manifest` 读取分区，明细仅在结果的 `_meta.data` 内。宿主仍需按协议处理可见性。
4. [服务端缓存](./api/server/manifest.ts)按完整报告 URL 共享索引和各分区的解析结果，最多 4 份，10 分钟过期。只有查看模块时才加载模块图，选择其他文件复用这份图。报告地址应指向固定的构建版本。

```json
{
  "manifestUrl": "rsdoctor://sample",
  "ui": "root = Report(\"初始 JS 分析\", [Split(Assets(), Modules())], \"initial\")"
}
```

## 报告和访问边界

- 使用单个 compiler 的 manifest。优先读取各分区的 `cloudData`，其次为 `data`。支持绝对 HTTP(S) 分片地址、相对地址及随整个报告目录复制的构建机路径。仅给出本地文件名或网页截图无法读取报告。多 compiler 报告需选定其中一个 manifest。
- [加载器](./api/server/source.ts)只读取五类分区，忽略源码映射、构建配置和模块代码分片。产物分片本身可能含源码，服务端只向卡片提供筛选后的字段。manifest 限 8 MiB，每个分区最多 128 个分片、传输 48 MiB、解压 192 MiB。缺失或失败的分区在摘要中标明，其他分区可独立使用。
- 示例没有身份认证，能连到服务的客户端均可调用工具。建议在可信网络使用，公网部署时在网关配置鉴权。远程报告及分片需要服务端能直接 GET，不会转发浏览器登录态。带签名的链接会出现在宿主工具参数中，只向可信宿主提供。
- 默认拒绝保留网段和私网，重定向及分片也会检查。如报告确实在可信内网，启动时用 `RSDOCTOR_TRUSTED_ORIGINS=https://reports.example.com,https://cdn.example.com` 明确列出来源。若本机 VPN 将公网域名映射到 198.18.0.0/15，可设置 `RSDOCTOR_PROXY_DNS=1` 仅允许这类 HTTPS 域名的默认端口。仅在信任本机代理和网络时启用。
- 统计 JS 原始字节，初始与异步按关联 chunk 的 `initial` 判断。模块和依赖用 `parsedSize`，多版本统计仅包含体积大于零的记录。模块按关联 chunk 排名，跳过拼接模块的聚合记录。压缩属于子阶段，不重复计入总耗时。
