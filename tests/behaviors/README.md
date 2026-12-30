# Modern.js 行为验证清单（Layer 1）

行为契约由人类维护和审核，仅定义需要验证的框架行为与底线，不写具体测试路径、文案、DOM 选择器或框架内部源码实现。

全局默认底线（由 Gate 2 自动生效，无需重复写）：无未捕获 JS 异常、无 4xx/5xx 资源错误、无 Hydration 报错、无进程异常退出。

按能力域存放行为，ID 是相对于本目录、不含扩展名的路径。例如 `builder/disable-html` 对应两个文件：

- [`builder/disable-html.md`](builder/disable-html.md) 是 Layer 1 契约，给出行为标题、适用形态、必须做到的和绝不能出现的结果。
- [`builder/disable-html.json`](builder/disable-html.json) 是 Layer 2 绑定，直接存放绑定对象，不以标题为键。迁移测试宿主时只需更新绑定，契约不变。

除根目录的 `README.md` 外，目录套件只接受行为 `.md` 和绑定 `.json`。在仓库根目录运行 `node scripts/behavior-verifier/preflight.mjs --list --format md` 可查看全部行为及其当前宿主，包括尚未绑定的行为。
