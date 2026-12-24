# 并行编译兼容嵌套异步 builderPlugins

- 适用形态：SSR 生产 build，`builderPlugins` 嵌套数组内包含 Promise 插件，关闭/开启 `performance.parallelBuild`。

## 必须做到的

单进程构建时插件在主进程生效一次；并行构建时插件在主进程和 worker 进程各生效一次。worker 中的插件输出带文档约定的 `[server]` 前缀，应用插件自己的标记可以区分两次执行。

## 绝不能出现的

不能在服务端编译中被忽略、解析失败，也不能在同一进程里重复执行。
