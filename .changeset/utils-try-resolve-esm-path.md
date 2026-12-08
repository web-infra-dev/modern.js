---
'@modern-js/utils': patch
---

fix(utils): decode the resolved file URL in the ESM build of `tryResolve`, so paths with `~` or spaces (e.g. Windows short names like `RUNNER~1`) resolve

fix(utils): ESM 构建下 `tryResolve` 解码解析得到的文件 URL，含 `~` 或空格的路径（如 Windows 短路径 `RUNNER~1`）可以正常解析
