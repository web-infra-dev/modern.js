import { Suspense, createContext, useContext, type ReactNode } from 'react';
import {
  createLibrary,
  defineComponent,
  Renderer,
} from '@openuidev/react-lang';
import {
  Boxes,
  CircleAlert,
  Clock3,
  Files,
  FolderTree,
  Layers3,
  type LucideIcon,
} from 'lucide-react';
import type { McpViewProps } from '@modern-js/mcp-apps/react';
import type { Payload, ReadSection } from '../../shared/report';
import * as spec from '../../shared/catalog';
import { ManifestProvider, useAssets, useSection } from './ManifestProvider';
import './report.css';

const fmt = (value: number) =>
  value.toLocaleString('en-US', { maximumFractionDigits: 1 });
const kb = (bytes: number) => fmt(bytes / 1024) + ' KiB';
const basename = (file: string) => file.split('/').pop();
const phase: Record<string, string> = {
  'bootstrap->beforeCompile': '启动准备',
  'beforeCompile->afterCompile': '编译',
  'afterCompile->done': '产物处理',
  'minify(processAssets)': '压缩（子阶段）',
};

function Heading({
  icon: Icon,
  title,
  hint,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
}) {
  return (
    <header>
      <Icon size={17} aria-hidden />
      <h2>{title}</h2>
      <span>{hint}</span>
    </header>
  );
}

function Summary() {
  const { data: s } = useAssets();
  const { data: deps } = useSection('packageGraph');
  const { data: timing } = useSection('summary');
  const duration = timing?.duration;
  return (
    <section className="numbers">
      {[
        ['JS 产物总体积', s ? kb(s.bytes) : '—'],
        [
          '初始 JS',
          !s ? '—' : s.unclassified ? '部分未知' : kb(s.initialBytes),
        ],
        ['依赖包记录', deps ? fmt(deps.count) : '—'],
        ['构建耗时', duration == null ? '—' : fmt(duration) + ' ms'],
      ].map(([name, value]) => (
        <div key={name}>
          <span>{name}</span>
          <strong>{value}</strong>
        </div>
      ))}
    </section>
  );
}
function Assets() {
  const { rows, error, scope, current, select } = useAssets();
  if (error) return <p role="alert">{error}</p>;
  return (
    <section className="sheet">
      <Heading
        icon={Files}
        title={{ all: 'JS 产物', initial: '初始 JS', async: '异步 JS' }[scope]}
        hint="原始大小 · 前 12 项"
      />
      {!rows.length && <p>当前范围没有 JS 产物。</p>}
      <div className="rankings">
        {rows.map(a => (
          <button
            type="button"
            key={a.name}
            className="asset"
            aria-pressed={a.name === current}
            onClick={() => select(a.name)}
            title={a.name}
          >
            <span className="filename">{basename(a.name)}</span>
            <small>
              {a.initial === null ? '未知' : a.initial ? '初始' : '异步'}
            </small>
            <b>{kb(a.bytes)}</b>
            <div className="bar">
              <i
                style={{ width: (100 * a.bytes) / (rows[0].bytes || 1) + '%' }}
              />
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
function Modules() {
  const { current, error: assetError } = useAssets();
  if (assetError || !current)
    return <p>{assetError || '当前范围没有 JS 产物。'}</p>;
  return <ModuleList name={current} />;
}
function ModuleList({ name }: { name: string }) {
  const { data, error } = useSection('moduleGraph', { asset: name });
  if (!data) return <p role="alert">{error}</p>;
  const { asset, modules, count } = data;
  return (
    <section className="sheet">
      <Heading
        icon={FolderTree}
        title="模块构成"
        hint={count + ' 个有体积的模块'}
      />
      {asset && (
        <p className="selection" title={asset}>
          {basename(asset)}
        </p>
      )}
      {!modules.length && <p>该产物没有可用的模块体积记录。</p>}
      <div className="rankings">
        {modules.map((m, i) => (
          <div key={i} className="module">
            <span className="index">{String(i + 1).padStart(2, '0')}</span>
            <span title={m.name}>
              {basename(m.name)}
              <small>{m.name.split('/').slice(0, -1).join('/')}</small>
            </span>
            <b>{kb(m.bytes)}</b>
          </div>
        ))}
      </div>
      {modules.length > 0 && (
        <footer>按 parsedSize 取前 10 项，模块体积与产物大小口径不同。</footer>
      )}
    </section>
  );
}
function Packages({ filter }: { filter?: 'all' | 'multiple' }) {
  const { data, error } = useSection('packageGraph');
  if (!data) return <p role="alert">{error}</p>;
  const multiple = filter === 'multiple';
  const rows = multiple ? data.multiple : data.rows;
  return (
    <section className="sheet">
      <Heading
        icon={Boxes}
        title={multiple ? '多版本依赖' : '依赖体积'}
        hint="前 12 项 · parsedSize"
      />
      {!rows.length && <p>没有符合条件的依赖体积记录。</p>}
      {rows.map((row, i) => (
        <div className="package" key={i}>
          <span>
            {row.name} <small>{row.version}</small>
          </span>
          {row.versions > 1 && <em>{row.versions} 个版本</em>}
          <div className="bar">
            <i style={{ width: (100 * row.bytes) / rows[0].bytes + '%' }} />
          </div>
          <b>{kb(row.bytes)}</b>
        </div>
      ))}
    </section>
  );
}
function Timings() {
  const { data, error } = useSection('summary');
  if (!data) return <p role="alert">{error}</p>;
  const rows = data.timings;
  const max = Math.max(...rows.map(r => r.ms), 1);
  return (
    <section className="sheet">
      <Heading icon={Clock3} title="编译阶段" hint="单次构建 · ms" />
      {!rows.length && <p>这份报告没有阶段耗时数据。</p>}
      {rows.map((t, i) => (
        <div key={i} className="package phase" title={t.name}>
          <span>
            {phase[t.name] ??
              (t.name.startsWith('minify(') ? '压缩（子阶段）' : t.name)}
          </span>
          <div className="bar">
            <i style={{ width: (100 * t.ms) / max + '%' }} />
          </div>
          <b>{fmt(t.ms)} ms</b>
        </div>
      ))}
      {!!rows.length && (
        <footer>
          总耗时为启动准备、编译和产物处理之和，压缩耗时不重复计入。
        </footer>
      )}
    </section>
  );
}

function Issues() {
  const { data, error } = useSection('errors');
  if (!data) return <p role="alert">{error}</p>;
  return (
    <section className="sheet">
      <Heading
        icon={CircleAlert}
        title="规则诊断"
        hint={`共 ${data.count} 条 · 最多展示 30 条`}
      />
      {!data.count && <p>没有记录到规则告警。</p>}
      {data.rows.map((row, index) => (
        <div key={index} className="issue">
          <code data-level={row.level}>{row.code || row.level}</code>
          <div>
            {row.title}
            {row.description && <small>{row.description}</small>}
          </div>
        </div>
      ))}
    </section>
  );
}

const Source = createContext<{ manifestUrl: string; read: ReadSection } | null>(
  null,
);
function Panel({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<p role="status">正在加载分区…</p>}>
      {children}
    </Suspense>
  );
}

const library = createLibrary({
  root: spec.Report.name,
  components: [
    defineComponent({
      ...spec.Report,
      component: function Root({ props, renderNode }) {
        const source = useContext(Source)!;
        return (
          <ManifestProvider
            {...source}
            scope={props.scope ?? 'all'}
            asset={props.asset}
          >
            <div className="rd-report">
              <div className="caption">
                <Layers3 size={16} />
                <strong>{props.title}</strong>
                <span>Rsdoctor</span>
              </div>
              <div className="sections">
                {props.blocks.map((block, i) => (
                  <Panel key={i}>{renderNode(block)}</Panel>
                ))}
              </div>
            </div>
          </ManifestProvider>
        );
      },
    }),
    defineComponent({
      ...spec.Split,
      component: ({ props, renderNode }) => (
        <div className="pair">
          <Panel>{renderNode(props.left)}</Panel>
          <Panel>{renderNode(props.right)}</Panel>
        </div>
      ),
    }),
    defineComponent({ ...spec.Summary, component: Summary }),
    defineComponent({ ...spec.Issues, component: Issues }),
    defineComponent({ ...spec.Assets, component: Assets }),
    defineComponent({ ...spec.Modules, component: Modules }),
    defineComponent({
      ...spec.Packages,
      component: ({ props }) => <Packages {...props} />,
    }),
    defineComponent({ ...spec.Timings, component: Timings }),
  ],
});

export function Report({
  manifestUrl,
  ui,
  read,
}: Payload & { read: ReadSection }) {
  return (
    <Source.Provider value={{ manifestUrl, read }}>
      <Renderer
        key={JSON.stringify([manifestUrl, ui])}
        library={library}
        response={ui}
        isStreaming={false}
      />
    </Source.Provider>
  );
}

export default function Diagnosis({
  ui,
  manifestUrl,
  mcpApp,
}: McpViewProps<Payload>) {
  return (
    <Report
      ui={ui}
      manifestUrl={manifestUrl}
      read={async query => {
        const result = await mcpApp.callServerTool({
          name: 'read_manifest',
          arguments: query,
        });
        if (result.isError || !result._meta?.data) {
          const first = result.content[0];
          throw new Error(
            first?.type === 'text'
              ? first.text
              : '请确认宿主支持卡片调用工具并转发 _meta。',
          );
        }
        return result._meta.data;
      }}
    />
  );
}
