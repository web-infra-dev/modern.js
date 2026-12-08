---
'@modern-js/utils': patch
---

fix(utils): only pick up tsconfig.server.json by convention when it extends tsconfig.json with module NodeNext

fix(utils): 只有继承 tsconfig.json 且 module 为 NodeNext 的 tsconfig.server.json 才会按约定使用
