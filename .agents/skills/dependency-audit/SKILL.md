---
name: dependency-audit
description: 为 Modern.js 维护者排查未声明依赖、源码循环引用和重复版本，比较仓库与用户应用的安装体积、耗时。适用于审查依赖改动、pnpm 严格模式缺包或安装变慢。
user-invocable: true
disable-model-invocation: true
metadata:
  internal: true
---

# 依赖审计

运行 `pnpm audit:dependencies` 查看整仓与默认应用两份报告。此命令不安装，但会重建 `.agents/runs/dependency-audit/user-app-fixture`。要保留原现场，加 `--keep-user-app-fixture`。只查一个包时，追加包目录，不生成应用。

只有要实测生成应用的安装耗时时，才直接运行 `node .agents/skills/dependency-audit/scripts/audit.mjs`。若传入 `--user-app=<目录>`，安装会发生在指定应用而非临时应用。`--measure-install` 则会在仓库根安装。在已有应用或仓库根安装前须先征得同意。

核对源码使用处后再建议补声明或断环，重复版本先核对版本范围与 peer 约束。安装体积不是构建产物体积，总耗时不能归因到单个包，未测量就标为未知。只给修复建议，不手改锁文件。修改已有 `package.json` 前展示拟议 diff 并取得确认。
