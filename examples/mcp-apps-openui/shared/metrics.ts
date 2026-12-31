export const metrics = {
  build: { label: '构建耗时', unit: 's' },
  compile: { label: '编译耗时', unit: 's' },
  cache: { label: '缓存命中率', unit: '%' },
  lcp: { label: '首屏 LCP', unit: 's' },
  bundle: { label: '首屏 JS', unit: 'KB' },
  vendor: { label: '第三方依赖', unit: 'KB' },
} as const;

export type Metric = keyof typeof metrics;

export type Build = Record<Metric, number> & {
  id: number;
  date: string;
  hash: string;
  change: string;
  stages: Record<string, number>;
  modules: Record<string, number>;
};
