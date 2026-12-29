import type { Build } from '../../shared/metrics';

// One build per day from a fictional storefront. Keep totals derived from their parts.
const samples = [
  // hash, commit, compile, minify, cache %, LCP, chart KB, locale KB, app KB
  ['f9b0f3a', '更新商品页文案', 68, 27, 92, 1.62, 0, 24, 86],
  ['44f0de1', '调整筛选器布局', 72, 28, 89, 1.58, 0, 24, 90],
  ['bbca875', '精简路由配置', 63, 25, 95, 1.55, 0, 24, 82],
  ['ac94d29', '增加库存提示', 77, 27, 88, 1.71, 0, 24, 94],
  ['e91d6c3', '优化图片加载', 69, 24, 94, 1.49, 0, 24, 90],
  ['b033aa2', '拆分列表组件', 73, 25, 91, 1.53, 0, 24, 88],
  ['d21ca65', '首页接入价格走势图', 78, 35, 89, 2.31, 188, 24, 96],
  ['40bcdae', '缩减图表默认配置', 72, 31, 93, 2.17, 172, 24, 93],
  ['cf18e23', '更新订单详情样式', 81, 32, 90, 2.24, 172, 24, 97],
  ['a83fc91', '调整 CI 缓存键策略', 139, 34, 46, 2.19, 172, 24, 94],
  ['9c8a241', '新增地区语言包', 148, 38, 42, 2.65, 172, 90, 98],
  ['ac5f183', '移除未使用的翻译', 132, 33, 53, 2.48, 172, 67, 97],
  ['b7e926f', '更新首页推荐模块', 146, 36, 44, 2.54, 172, 67, 110],
  ['e42dc07', '优化商品列表渲染', 141, 35, 49, 2.42, 172, 67, 101],
] as const;

export const builds: Build[] = samples.map(
  ([hash, change, compile, minify, cache, lcp, chart, locale, app], index) => {
    const stages = { 编译: compile, 压缩: minify, 类型检查: 18, 产物写入: 7 };
    const modules = {
      图表库: chart,
      基础依赖: 125,
      业务代码: app,
      语言包: locale,
    };
    return {
      id: 1284 + index,
      date: `06/${10 + index}`,
      hash,
      change,
      compile,
      cache,
      lcp,
      stages,
      modules,
      build: Object.values(stages).reduce((a, b) => a + b),
      bundle: Object.values(modules).reduce((a, b) => a + b),
      vendor: chart + modules.基础依赖,
    };
  },
);
