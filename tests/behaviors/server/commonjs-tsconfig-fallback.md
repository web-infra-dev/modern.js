# CommonJS 项目无需单独的服务端 tsconfig 即可交付自定义服务

- 适用形态：CommonJS 项目的根 tsconfig 继承 Modern 的 bundler 预设，未设置单独的服务端 tsconfig，生产构建和服务。

## 必须做到的

构建成功且不提示必须补建服务端 tsconfig。禁用 ESM `require()` 兼容层的 Node 进程能加载交付的自定义服务配置，生产请求能得到通过 TypeScript 路径别名导入的数据。

## 绝不能出现的

构建虽然成功，却没有交付 CommonJS 消费方可加载的产物，或生产服务没有保留路径别名依赖提供的结果。
