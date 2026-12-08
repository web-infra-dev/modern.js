# 入口与运行时：保留入口行为

- `App.config`、`routes/layout` 的 `config`、函数式 `runtime` 或 `package.json` 的 `modernConfig.runtime` 都应迁到 `src/modern.runtime.*`。合并进已有 `defineRuntimeConfig`，不要覆盖插件。报告若提示冲突，旧值可能已作为注释追加到运行时文件；注释不生效。
- `App.init` 或 layout 的 `init` 需要运行时插件。把需要在渲染前执行的逻辑注册到 `setup(api)` 的 `api.onBeforeRender(context => …)`，加入现有 `plugins`。核对初始化时机、上下文和调用次数后，再清除旧赋值或导出。
- 多入口用 `defineRuntimeConfig(entryName => …)` 分支，把同一入口的 App 与 layout 配置、插件合并到对应分支，不要把某个入口的初始化应用到所有入口。
- 路由入口同时出现 `App.*` 或 `index.*` 时先确认实际入口，不移动 `routes/page.*`、`routes/layout.*`。无法识别的自定义 bootstrap 要保留原初始化依赖和顺序，再用 `createRoot()` / `render()` 挂载。
- `useRuntimeContext as …` 要沿本地绑定核对调用点：React 19+ 用 `use(RuntimeContext)`，较早版本用 `useContext(RuntimeContext)`。注意 `isBrowser` 在顶层，不要只替换函数名而保留失效的旧字段。
