# Storybook 集成测试

[静态预览行为](../../behaviors/storybook/static-client-preview.md)已通过完整验证。下面的阻塞仅影响开发服务中新 story 的发现与热更新，不影响静态构建。

## 开发态：新增 story 的预览验证受阻

新 story 出现在侧栏后，预取或打开它时，预览不能因暂时找不到该 story 而产生未处理的加载异常。即使热更新到达后组件最终正常显示，也不能视为这次预览成功。

在默认懒编译配置下，如果侧栏索引先于预览热更新到达，浏览器会报告未处理的 Promise 拒绝。因此 `storybook/dev-preview-hot-update` 尚未通过慢网验证（Gate 6）。见[上游 issue #690](https://github.com/rstackjs/storybook-rsbuild/issues/690) 和[独立复现](https://github.com/GiveMe-A-Name/storybook-sidebar-race-demo)。

仓库采用兼容的修复版本后，应保留默认懒编译和浏览器异常检查，重新运行该行为的完整验证。仅关闭上游 issue 或看到组件最终渲染，都不能解除验证阻塞。
