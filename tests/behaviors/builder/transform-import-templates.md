# 自定义导入模板选择组件子路径和对应样式

- 适用形态：Modern.js 的 TypeScript + Rspack CSR 生产构建，开启类型检查，并在浏览器中加载构建产物。

## 必须做到的

应用配置的类型检查接受 `source.transformImport` 中的字符串模板 `customName` 与 `customStyleName`。应用从库入口具名导入组件时，生产页面呈现 `customName` 选中的组件子模块，并应用 `customStyleName` 选中的样式。

## 绝不能出现的

构建成功，但页面仍呈现库根入口的回退实现，或者缺少、误用了所选组件的样式。转换本身也不能让未导入组件的独立样式影响页面。
