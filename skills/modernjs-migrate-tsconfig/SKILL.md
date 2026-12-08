---
name: modernjs-migrate-tsconfig
description: 把 Modern.js 3 应用的 tsconfig 迁到 bundler 基线：把 baseUrl 等价改写成 paths、补 BFF 的 @api/* 别名、为 CommonJS 项目生成 tsconfig.server.json。在「升级 TypeScript 6/7 后 tsconfig 报 TS5101/TS5102（baseUrl 废弃/移除）、升级到 bundler 模式的 @modern-js/tsconfig 基线、BFF 服务端编译提示缺少 tsconfig.server.json」时使用。升级 Modern.js 3.14+ 后出现 TS7016 / TS2307 / TS1202 / TS1203 新类型错误时也使用：先按「升级后出现新的类型错误」把 extends 改为 @modern-js/tsconfig/legacy。
---

# Migrate Modern.js tsconfig

本 skill 只改 `projectDir` 下的 `tsconfig.json`，必要时新增 `tsconfig.server.json`，不动源码。规则以文档 `guides/basic-features/typescript`「迁移存量项目」为准。

## 升级后出现新的类型错误

Modern.js 3.14 起 `@modern-js/tsconfig/base` 改为 `module: ESNext` + `moduleResolution: bundler`。项目 `tsconfig.json` 继承 `base`、没写这两个字段时，升级后可能出现以下报错，`modern build` 因类型检查失败：

| 报错                                                                                    | 原因                                       |
| --------------------------------------------------------------------------------------- | ------------------------------------------ |
| `TS7016: Could not find a declaration file for module '<包名>'`                         | 依赖包 `exports` 没有声明类型文件          |
| `TS2307: Cannot find module '<包名>/<内部路径>' or its corresponding type declarations` | 导入了依赖包 `exports` 之外的内部路径      |
| `TS1202` / `TS1203`                                                                     | 使用了 `import x = require()` / `export =` |

处理方式：把 `tsconfig.json` 的 `extends` 改为 `@modern-js/tsconfig/legacy`（与 3.13 及更早版本的 `base` 相同），其他字段不动，然后执行 `npx tsc --noEmit -p tsconfig.json` 确认报错消失。不需要运行下面的迁移脚本。

`legacy` 在 TypeScript 6 下要在 `compilerOptions` 加 `"ignoreDeprecations": "6.0"`，TypeScript 7 下不能使用。项目使用 TypeScript 7 时保留 `base`，按文档 `guides/basic-features/typescript`「升级后出现新的类型错误」逐项修复。

## 前置检查

```bash
git -C <projectDir> status --porcelain
```

工作区非空时停止，提示先 `git commit`/`git stash`，便于回看与回滚改动。

## 执行

```bash
node scripts/migrate-tsconfig.mjs <projectDir>
```

结果写入 `<projectDir>/.agents/runs/modernjs-migrate-tsconfig/report.json`（`changed` / `manual`）。重复执行不会产生新改写。

| 项目现状                                                                                                                               | 自动改写                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compilerOptions.baseUrl` 存在                                                                                                         | `paths` 每个目标加上原 `baseUrl` 前缀（改为相对 tsconfig 目录）；源码里有靠 `baseUrl` 解析的裸导入（如 `import 'src/foo'`）时补 `"*": ["<baseUrl>/*"]`；最后删除 `baseUrl` |
| 有 `api/lambda`，`paths` 缺 `@api/*`                                                                                                   | 补 `"@api/*": ["./api/lambda/*"]`                                                                                                                                          |
| `package.json#type` 不是 `module`，有 `api/` 或 `server/`，没有 `tsconfig.server.json`，`modern.config.*` 也没配 `server.tsconfigPath` | 写入标准 `tsconfig.server.json`（`extends ./tsconfig.json` + `module/moduleResolution: NodeNext` + `noEmit: false` + `declaration: false`）                                |

## 人工清单

| 人工项                                                              | 处理                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tsconfig.json` 含注释或尾逗号                                      | 脚本不改写该文件，按 `manual` 中列出的每项手动修改                                                                                                                                                                    |
| `baseUrl` 写在 `extends` 的父配置里                                 | 在父配置中按上表同样规则改写                                                                                                                                                                                          |
| `paths` 写在 `extends` 的父配置里、`tsconfig.json` 自身没有 `paths` | `paths` 是整项覆盖，脚本不在子文件里新写 `paths`（否则父配置的别名全部失效）：需要补 `"*"` 或 `@api/*`、或要删除子文件的 `baseUrl` 时，按 `manual` 的提示在父配置中修改，或把 `paths` 复制到 `tsconfig.json` 后再改写 |
| `api/`、`server/`、`shared/` 里有不带扩展名的相对 `import('./x')`   | 生成的 `tsconfig.server.json` 是 NodeNext，`import()` 会保留为原生 ESM 导入：按 `manual` 列出的位置改成 `import('./x.js')`，否则 tsc 报 TS2835、运行时找不到模块                                                      |

## 验证

```bash
npx tsc -p <projectDir>/tsconfig.json --noEmit
```

再执行一次 `build`，确认 BFF / 自定义 Server 产物正常。
