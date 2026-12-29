import { McpServer } from '@modelcontextprotocol/server';
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import {
  createBffHandlers,
  registerUiResources,
} from '@modern-js/mcp-apps/server';
import { createParser } from '@openuidev/lang-core';
import { z } from 'zod';
import * as spec from '../../shared/catalog';
import { examples } from '../../shared/examples';
import { metrics } from '../../shared/metrics';
import { builds } from '../server/builds';

const parser = createParser(spec.catalog.toJSONSchema(), spec.catalog.root);

// OpenUI's parser can recover from malformed input. Require a complete, static
// tree here so a host can correct a bad tool call instead of showing a partial UI.
function node(component: { name: string; props: z.ZodObject }) {
  return z.object({
    typeName: z.literal(component.name),
    props: component.props,
  });
}
const panel = z.union([
  node(spec.Trend),
  node(spec.Breakdown),
  node(spec.Compare),
]);
const blocks = z.union([
  panel,
  node(spec.Finding),
  node(spec.Metrics),
  node(spec.Changes),
  node({ ...spec.Split, props: z.object({ left: panel, right: panel }) }),
]);
const report = node({
  ...spec.Report,
  props: spec.Report.props.extend({ blocks: z.array(blocks).min(1).max(8) }),
});

function validate(ui: string) {
  const result = parser.parse(ui);
  const { root, meta, mutationStatements, queryStatements } = result;
  if (meta.errors.length) return meta.errors[0].message;
  if (meta.unresolved.length)
    return `未定义的引用：${meta.unresolved.join(', ')}`;
  if (meta.orphaned.length) return `未使用的定义：${meta.orphaned.join(', ')}`;
  if (
    mutationStatements.length ||
    queryStatements.length ||
    result.rootExpression ||
    Object.keys(result.stateDeclarations).length ||
    root?.hasDynamicProps
  ) {
    return '只支持静态组件参数，数据和交互由卡片提供。';
  }
  if (meta.incomplete || !report.safeParse(root).success) {
    return '需要完整的 root = Report("标题", [区块])，请检查组件、参数和嵌套层级。';
  }
}

const signatures = Object.values(spec.catalog.toSpec().components)
  .map(({ signature, description }) => `${signature} — ${description}`)
  .join('\n');
const instructions = `为 storefront-web 的模拟构建记录生成 OpenUI Lang。先用 get_build_history 查询数据，再将 DSL 传给 render_ui 的 ui 参数。
每行一条 name = Component(...)。从 root = Report(...) 开始。按位置传参，使用双引号，可嵌套或引用其他行。仅使用下列组件，不使用 Markdown、Query、Mutation、变量或表达式。图表和表格会自动读取构建数据。\n
${signatures}\n
指标：${Object.entries(metrics)
  .map(([key, m]) => `${key} = ${m.label} (${m.unit})`)
  .join('，')}。\n
示例（按问题自由选取区块）：\n${examples[0].ui}`;

const text = (value: string) => ({ type: 'text' as const, text: value });

async function createServer(request: Request) {
  const server = new McpServer({ name: 'pulse', version: '1.0.0' });
  const views = await registerUiResources(server, { request });
  server.registerTool(
    'get_openui_spec',
    {
      description:
        '分析构建变慢、首屏性能或产物大小时，获取组件签名和 OpenUI 语法。结合 get_build_history 后调用 render_ui。',
      inputSchema: z.object({}),
    },
    async () => ({ content: [text(instructions)] }),
  );

  server.registerTool(
    'get_build_history',
    {
      description:
        '查询 storefront-web 最近 14 次模拟构建、提交、阶段耗时 (s)、缓存命中率 (%)、LCP (s) 和首屏 JS 模块大小 (KB)。用 get_openui_spec 和 render_ui 展示分析。',
      inputSchema: z.object({}),
    },
    async () => ({ content: [text(JSON.stringify(builds))] }),
  );

  server.registerTool(
    'get_build_log',
    {
      description: '按构建编号查看模拟 CI 日志，核对缓存键、耗时和产物。',
      inputSchema: z.object({ id: z.number().int() }),
    },
    async ({ id }) => {
      const row = builds.find(build => build.id === id);
      if (!row) return { isError: true, content: [text('未找到该构建。')] };
      const key = id < 1293 ? 'lockfile' : 'commit-' + row.hash;
      return {
        content: [
          text(
            [
              `[checkout] main@${row.hash}  #${id}`,
              `[cache] key=${key}  hit=${row.cache}%`,
              `[build] ${Object.entries(row.stages)
                .map(([name, time]) => name + ' ' + time + 's')
                .join('  ')}`,
              `[output] ${row.bundle} KB  LCP ${row.lcp}s`,
            ].join('\n'),
          ),
        ],
      };
    },
  );

  registerAppTool(
    server,
    'render_ui',
    {
      description:
        '用 get_openui_spec 的 OpenUI Lang 展示交互式研发效能报告。仅传 UI 描述，指标来自服务端。',
      inputSchema: z.object({ ui: z.string().trim().min(1).max(4096) }),
      _meta: { ui: { resourceUri: views.report } },
    },
    async ({ ui }) => {
      const error = validate(ui);
      if (error) return { isError: true, content: [text(error)] };
      return {
        content: [
          text('已生成 storefront-web 研发效能报告（14 次模拟构建）。'),
        ],
        structuredContent: { ui, builds },
      };
    },
  );
  return server;
}

export const { POST, GET, DELETE } = createBffHandlers(createServer);
