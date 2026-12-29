import { createLibrary, defineComponent } from '@openuidev/lang-core';
import { z } from 'zod';
import { metrics, type Metric } from './metrics';

// Keep the server's component signatures independent of React and browser code.
const metric = z.enum(Object.keys(metrics) as Metric[]);
const keys = z.array(metric).min(1).max(6);
export const Finding = defineComponent({
  name: 'Finding',
  description: '一句基于构建记录的分析结论和排查建议。避免把相关性断言为因果。',
  props: z.object({ text: z.string().min(1).max(240) }),
  component: null,
});
export const Metrics = defineComponent({
  name: 'Metrics',
  description: '1 到 6 个指标卡，显示当前值、相对首条记录的变化和迷你趋势图。',
  props: z.object({ keys }),
  component: null,
});
export const Trend = defineComponent({
  name: 'Trend',
  description: '单个指标的交互式趋势图。可选中一次构建查看详情。',
  props: z.object({ metric }),
  component: null,
});
export const Breakdown = defineComponent({
  name: 'Breakdown',
  description: '展示所选构建的耗时阶段或 JS 模块构成。',
  props: z.object({ group: z.enum(['stages', 'modules']) }),
  component: null,
});
export const Changes = defineComponent({
  name: 'Changes',
  description: '按指定指标查看逐次变更和提交记录，可展开核对构建明细。',
  props: z.object({ metric }),
  component: null,
});
export const Compare = defineComponent({
  name: 'Compare',
  description: '将所选构建与首条记录按指标逐项对比。',
  props: z.object({ keys }),
  component: null,
});
const panel = z.union([Trend.ref, Breakdown.ref, Compare.ref]);
export const Split = defineComponent({
  name: 'Split',
  description: '并排展示两个面板，左侧较宽。窄屏自动堆叠。',
  props: z.object({ left: panel, right: panel }),
  component: null,
});
export const Report = defineComponent({
  name: 'Report',
  description: '报告根节点。按问题自由选取和排列 1 到 8 个区块。',
  props: z.object({
    title: z.string().min(1).max(100),
    blocks: z
      .array(
        z.union([
          Finding.ref,
          Metrics.ref,
          Trend.ref,
          Breakdown.ref,
          Changes.ref,
          Compare.ref,
          Split.ref,
        ]),
      )
      .min(1)
      .max(8),
  }),
  component: null,
});
export const catalog = createLibrary({
  root: Report.name,
  components: [
    Report,
    Finding,
    Metrics,
    Trend,
    Breakdown,
    Changes,
    Compare,
    Split,
  ],
});
