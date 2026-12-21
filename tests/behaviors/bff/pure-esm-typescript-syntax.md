# 开发时纯 ESM BFF 能运行需要转换的 TypeScript 语法

- 适用形态：纯 ESM 项目的开发服务，BFF 处理器使用 TypeScript。

## 必须做到的

接口返回由 TypeScript 枚举、构造器参数属性以及通过相对 `.js` 说明符导入的 TypeScript 服务共同计算出的业务值。

## 绝不能出现的

只擦除类型导致处理器不能运行，或找不到 `.js` 说明符对应的 TypeScript 服务。
