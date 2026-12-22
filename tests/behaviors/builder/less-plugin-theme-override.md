# 并行编译 Less 时页面使用配置覆盖的主题色

- 适用形态：生产构建，`tools.less.parallel: true`。

## 必须做到的

通过 `lessLoaderOptions.lessOptions.modifyVars` 覆盖样式表中已有的颜色变量时，使用该变量的页面元素应呈现配置指定的颜色。

## 绝不能出现的

构建成功，但页面忽略嵌套的变量覆盖，仍呈现源码中的默认颜色。
