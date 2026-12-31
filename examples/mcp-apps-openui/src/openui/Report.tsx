import { useState } from 'react';
import {
  createLibrary,
  defineComponent,
  Renderer,
} from '@openuidev/react-lang';
import type { McpViewProps } from '@modern-js/mcp-apps/react';
import { Sparkles } from 'lucide-react';
import * as spec from '../../shared/catalog';
import type { Build } from '../../shared/metrics';
import { BuildData, useBuilds } from './context';
import { BreakdownChart, MetricCards, TrendChart } from './Charts';
import { CommitHistory, Comparison } from './Tables';
import './report.css';

const library = createLibrary({
  root: spec.Report.name,
  components: [
    defineComponent({
      ...spec.Report,
      component: function Report({ props, renderNode }) {
        const { builds, current, select } = useBuilds();
        return (
          <div className="blocks">
            <div className="title">
              <h1>{props.title}</h1>
              <select
                value={current.id}
                aria-label="当前构建"
                onChange={event =>
                  select(builds.find(b => b.id === Number(event.target.value))!)
                }
              >
                {builds
                  .slice()
                  .reverse()
                  .map((row, i) => (
                    <option key={row.id} value={row.id}>
                      {i ? row.date : '最新构建'} · #{row.id}
                    </option>
                  ))}
              </select>
            </div>
            {renderNode(props.blocks)}
          </div>
        );
      },
    }),
    defineComponent({
      ...spec.Finding,
      component: ({ props }) => (
        <div className="finding">
          <Sparkles size={17} />
          {props.text}
        </div>
      ),
    }),
    defineComponent({
      ...spec.Metrics,
      component: ({ props }) => <MetricCards items={props.keys} />,
    }),
    defineComponent({
      ...spec.Split,
      component: ({ props, renderNode }) => (
        <div className="split">
          {renderNode(props.left)}
          {renderNode(props.right)}
        </div>
      ),
    }),
    defineComponent({
      ...spec.Trend,
      component: ({ props }) => <TrendChart {...props} />,
    }),
    defineComponent({
      ...spec.Breakdown,
      component: ({ props }) => <BreakdownChart {...props} />,
    }),
    defineComponent({
      ...spec.Changes,
      component: ({ props }) => <CommitHistory {...props} />,
    }),
    defineComponent({
      ...spec.Compare,
      component: ({ props }) => <Comparison items={props.keys} />,
    }),
  ],
});

export type ReportData = { ui: string; builds: Build[] };

export function ReportView({
  ui,
  builds,
  readLog,
}: ReportData & { readLog: (id: number) => Promise<string> }) {
  const [selected, select] = useState<Build>();
  return (
    <BuildData.Provider
      value={{
        builds,
        current: selected ?? builds[builds.length - 1],
        select,
        readLog,
      }}
    >
      <div className="report">
        <Renderer library={library} response={ui} isStreaming={false} />
      </div>
    </BuildData.Provider>
  );
}

export default function ReportCard({
  ui,
  builds,
  mcpApp,
}: McpViewProps<ReportData>) {
  return (
    <main className="card">
      <small>storefront-web · main · 模拟数据</small>
      <ReportView
        key={ui}
        ui={ui}
        builds={builds}
        readLog={async id => {
          const result = await mcpApp.callServerTool({
            name: 'get_build_log',
            arguments: { id },
          });
          if (result.isError || result.content[0]?.type !== 'text')
            throw new Error('Log unavailable');
          return result.content[0].text;
        }}
      />
    </main>
  );
}
