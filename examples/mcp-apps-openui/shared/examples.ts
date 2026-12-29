// Sample DSL programs for the standalone playground. The MCP server accepts
// new compositions from a host without matching a question to these examples.
export const examples = [
  {
    label: '构建诊断',
    ui: `root = Report("最近的构建为什么变慢了？", [finding, overview, charts, changes])
finding = Finding("从 #1293 开始，编译耗时明显增加，缓存命中率同步下降。建议优先检查 CI 缓存键的变更。")
overview = Metrics(["build", "compile", "cache"])
charts = Split(Trend("build"), Breakdown("stages"))
changes = Changes("build")`,
  },
  {
    label: '首屏性能',
    ui: `root = Report("首屏加载从哪次发布开始变慢？", [finding, vitals, trend, changes])
finding = Finding("#1290 引入价格走势图后，LCP 和首屏 JS 体积同时上升。可以先验证按需加载图表的效果。")
vitals = Metrics(["lcp", "bundle", "vendor"])
trend = Trend("lcp")
changes = Changes("lcp")`,
  },
  {
    label: '产物分析',
    ui: `root = Report("哪些模块推高了首屏 JS 体积？", [summary, evidence, details])
summary = Finding("图表库是最大的新增模块，其次是语言包。可以对比 #1290 和 #1294 的模块变化。")
evidence = Split(Trend("bundle"), Breakdown("modules"))
details = Compare(["bundle", "vendor", "lcp", "build"])`,
  },
];
