---
'@modern-js/server-utils': patch
---

fix(server-utils): write the generated server tsconfig per output directory so parallel builds of one app no longer overwrite each other's

fix(server-utils): 服务端编译的临时 tsconfig 按输出目录分别生成，同一应用并行构建时不再互相覆盖
