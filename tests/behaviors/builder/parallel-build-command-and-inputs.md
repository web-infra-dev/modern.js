# 并行编译两端都按当前命令和本轮输入生成产物

- 适用形态：SSR 生产 `deploy` 与 `build`，关闭/开启 `performance.parallelBuild`。

## 必须做到的

执行 `deploy` 时，开/关并行的客户端和服务端产物都反映 `deploy` 命令。在 `build` 中由异步 `onBeforeBuild` 生成的本轮新值进入两端产物；并行时服务端编译确实发生在独立 worker 进程。

## 绝不能出现的

worker 不能偷换成 `build` 命令，不能漏掉任何一端，不能重复生成入口标记，也不能沿用上一轮遗留的输入。
