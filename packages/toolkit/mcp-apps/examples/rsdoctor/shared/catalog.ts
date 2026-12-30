import { createLibrary, defineComponent } from '@openuidev/lang-core';
import { z } from 'zod';
import { scopes } from './report';

function panel(name: string, description: string) {
  return defineComponent({
    name,
    description,
    props: z.object({}),
    component: null,
  });
}

export const Summary = panel(
  'Summary',
  '整次构建的 JS 总量、初始 JS、依赖数、耗时。只在需要概览时使用。',
);
export const Issues = panel(
  'Issues',
  '展示 Rsdoctor 规则诊断。仅在 issues.count 大于 0 时推荐。',
);
export const Assets = panel(
  'Assets',
  '按体积展示 JS 文件，可点击联动 Modules。需要 chunkGraph。',
);
export const Modules = panel(
  'Modules',
  '选中产物的模块体积排名。需要 chunkGraph 和 moduleGraph。',
);
export const Timings = panel('Timings', '展示编译各阶段耗时。需要 summary。');
export const Packages = defineComponent({
  name: 'Packages',
  description:
    '依赖体积排名。multiple 只看存在多个版本的依赖。需要 packageGraph。',
  props: z.object({ filter: z.enum(['all', 'multiple']).optional() }),
  component: null,
});
const child = z.union([
  Issues.ref,
  Assets.ref,
  Modules.ref,
  Packages.ref,
  Timings.ref,
]);
export const Split = defineComponent({
  name: 'Split',
  description: '将两个不同的明细面板并排展示，窄屏自动换行。',
  props: z.object({ left: child, right: child }),
  component: null,
});
export const Report = defineComponent({
  name: 'Report',
  description:
    '标题和 1 至 6 个区块。scope 仅筛选 JS，默认 all。asset 可选，使用分析返回的完整产物名，默认选该范围最大的 JS。',
  props: z.object({
    title: z.string().trim().min(1).max(80),
    blocks: z
      .array(z.union([Summary.ref, child, Split.ref]))
      .min(1)
      .max(6),
    scope: z.enum(scopes).optional(),
    asset: z.string().min(1).max(1024).optional(),
  }),
  component: null,
});
export const library = createLibrary({
  root: Report.name,
  components: [
    Report,
    Summary,
    Issues,
    Assets,
    Modules,
    Timings,
    Packages,
    Split,
  ],
});

export const examples = [
  'root = Report("初始 JS 体积分析", [Split(Assets(), Modules())], "initial")',
  'root = Report("检查重复依赖", [Issues(), Packages("multiple")])',
  'root = Report("构建耗时", [Timings()])',
];
