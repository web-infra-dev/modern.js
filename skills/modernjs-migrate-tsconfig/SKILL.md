---
name: modernjs-migrate-tsconfig
description: 把 Modern.js 3 应用的 tsconfig 迁到 bundler 基线：把 baseUrl 等价改写成 paths、补 BFF 的 @api/* 别名、为 CommonJS 项目生成 tsconfig.server.json。在「升级 Modern.js 3.14+ 后类型检查出现 TS7016/TS2307/TS1202/TS1203、项目临时回退到 @modern-js/tsconfig/legacy 后要迁回 base、升级 TypeScript 6/7 后 tsconfig 报 TS5101/TS5102（baseUrl 废弃/移除）、升级到 bundler 模式的 @modern-js/tsconfig 基线、BFF 服务端编译提示缺少 tsconfig.server.json」时使用。
---

# Migrate Modern.js tsconfig

脚本只改 `projectDir` 下的 `tsconfig.json`，必要时新增 `tsconfig.server.json`；之后按「修复新 base 下的类型错误」修改源码。规则以文档 `guides/basic-features/typescript`「升级到 3.14」为准。

## 前置检查

```bash
git -C <projectDir> status --porcelain
```

工作区非空时停止，提示先 `git commit`/`git stash`，便于回看与回滚改动。

## 执行

1. 如果 `tsconfig.json` 的 `extends` 是 `@modern-js/tsconfig/legacy`（升级后为规避类型错误临时回退的项目），先改回 `@modern-js/tsconfig/base`，再继续下面的步骤。
2. 运行脚本迁移配置：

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

## 修复新 base 下的类型错误

配置迁移完成后执行 `npx tsc -p <projectDir>/tsconfig.json --noEmit`。新 `base` 使用 `moduleResolution: bundler`（按依赖包的 `exports` 解析）和 `module: ESNext`，可能出现下面这些错误。逐处修改源码或 `tsconfig.json`，不要把 `extends` 改回 `legacy`：

| 报错                                                                                    | 原因                                  | 修改                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TS7016: Could not find a declaration file for module '<包名>'`                         | 依赖包的 `exports` 没有声明类型文件   | 优先升级依赖到 `exports` 声明了类型的版本；否则在项目的声明文件（如 `types/shims.d.ts`）中写 `declare module '<包名>';`。需要保留类型时，在 `paths` 中为包内的类型文件加别名 `"<包名>/__types__": ["./node_modules/<包名>/<类型文件路径>"]`（路径取自报错里的 `There are types at`），声明改为 `declare module '<包名>' { export * from '<包名>/__types__'; }`。声明文件所在目录要同时加入 `tsconfig.json` 和 `tsconfig.server.json` 的 `include`。**不要**在 `paths` 中把包名直接映射到 `.d.ts`：构建和服务端编译也读 `paths`，会解析到类型文件，导致构建失败或运行时报错 |
| `TS2307: Cannot find module '<包名>/<内部路径>' or its corresponding type declarations` | 导入了依赖包 `exports` 之外的内部路径 | 查看该包 `package.json` 的 `exports`，改为从声明的入口导入（例如 `@reduxjs/toolkit/dist/index` 改为 `@reduxjs/toolkit`）；找不到等价入口时列入人工清单                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TS1202: Import assignment cannot be used when targeting ECMAScript modules`            | 使用了 `import x = require('<模块>')` | 改为 `import * as x from '<模块>'`；如果随后报 TS2497（模块类型用的是 `export =`），改为 `import x from '<模块>'`。不要一律改成默认导入：TypeScript 编译出的 CommonJS 包没有 `default`，类型检查不报错，运行时拿到 `undefined`                                                                                                                                                                                                                                                                                                                                             |
| `TS1203: Export assignment cannot be used when targeting ECMAScript modules`            | 使用了 `export =`                     | 改为 `export default`；如果有 CommonJS 代码通过 `require()` 使用这个文件，它们拿到的值会变成 `{ default: ... }`，把调用方列入人工清单                                                                                                                                                                                                                                                                                                                                                                                                                                      |

修改后重新执行 `tsc --noEmit`，直到不再出现上表中的错误。其他与本次迁移无关的类型错误不要顺手修改，列入报告。

## 验证

```bash
npx tsc -p <projectDir>/tsconfig.json --noEmit
```

再执行一次 `modern build`，确认构建成功。构建成功不代表产物可用：执行 `modern serve`，打开页面确认没有运行时报错；有 BFF 时调用一个改动涉及的接口，确认返回正常。
