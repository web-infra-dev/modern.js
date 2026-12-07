---
name: modernjs-feature-enable
description: 查询已有 Modern.js v3 应用的功能状态，或按请求启用 BFF、SSG、styled-components，生成 Tailwind CSS v3 或自定义 Web Server 骨架。
---

# 为已有 v3 应用启用功能

以下命令从本 skill 目录执行，`projectDir` 为目标应用的绝对路径。

1. **先扫描**：`node scripts/scan.mjs "$projectDir"`。询问原因、可用功能或当前状态时，到扫描为止：它写入 `.agents/runs/modernjs-feature-enable/context.json`，不改应用源码。若判定为 v2，建议 `modernjs-migrate-to-v3`，不要运行 v3 已移除的 `modern new`。
2. **仅在用户明确要求启用某项、目标明确且扫描通过时**，直接执行 `node scripts/enable.mjs "$feature" "$projectDir"`。通常追加 `--install`。若用户不希望安装、离线、工作区锁文件有未提交改动，或无法确认脚本会选对包管理器，则不加该参数。告知用户待执行的安装命令，不猜测包管理器。
3. **按结果验证**：读取应用 `.agents/runs/modernjs-feature-enable/report.json`，区分已改内容、安装结果及 `manual` 中仍需处理的项。已安装的不重复安装。用应用的 build 或 dev 命令验证，不以 `auto` 级别代替验证。遇到需人工决定的配置，按 `context.json` 里该功能的 `doc` 查阅参考。

扫描结果是本工具的启用范围，不是框架的功能全集。Tailwind 主版本、Server 中间件逻辑由项目决定。微前端是独立的主机与远端架构选择，`microFrontend` 只输出方案，不启用插件。
