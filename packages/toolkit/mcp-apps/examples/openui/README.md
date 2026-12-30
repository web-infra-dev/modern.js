# OpenUI 商品卡片

在仓库根目录执行以下命令。

```bash
pnpm install
pnpm --filter @examples/mcp-apps-openui build
pnpm --filter @examples/mcp-apps-openui serve
```

[本地预览](http://localhost:8090/)直接渲染示例 DSL。要让模型生成 DSL，在支持 MCP Apps 的宿主中连接 `http://localhost:8090/api/mcp`，输入「展示一款售价 299 元的降噪耳机」。

1. [shared/product.tsx](./shared/product.tsx) 用 `defineComponent` 定义商品描述、属性和 React 组件，用 `createLibrary` 指定根组件。
2. [api/lambda/mcp.ts](./api/lambda/mcp.ts) 调用 `createOpenUITools` 注册两个工具。宿主模型通过 `get_openui_spec` 获取规范，再调用 `render_ui`。
3. [src/Card.tsx](./src/Card.tsx) 收到通过校验的 `ui`，使用同一个组件库渲染。

`render_ui` 的示例参数如下。

```json
{ "ui": "root = Product(\"降噪耳机\", 299)" }
```
