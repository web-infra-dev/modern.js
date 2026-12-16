---
'@modern-js/utils': patch
---

perf(utils): `@modern-js/utils/lodash` resolves to a single file when Node.js imports it as ESM, so the server and the CLI of an ESM project no longer read every `lodash-es` file at startup. Bundlers and CommonJS resolve the same files as before

perf(utils): Node.js 以 ESM 方式加载 `@modern-js/utils/lodash` 时解析到单个文件，ESM 项目的服务端和 CLI 启动时不再逐个读取全部 `lodash-es` 文件。打包器与 CommonJS 解析到的文件不变
