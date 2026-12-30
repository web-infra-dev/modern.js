import { useEffect, useRef, useState } from 'react';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { ArrowRight, Check, Code2, Copy, Link2, Plug, X } from 'lucide-react';
import {
  sample,
  type Payload,
  type ReadSection,
  type Section,
} from '../../shared/report';
import { Report } from '../report/Diagnosis';
import './page.css';

const endpoint = '/api/mcp';
async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client(
    { name: 'rsdoctor-preview', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint, location.origin)),
    );
    const result = await client.callTool({ name, arguments: args });
    const first = result.content[0];
    const text = first?.type === 'text' ? first.text : '';
    if (result.isError) throw new Error(text || '调用失败');
    return { text, props: result.structuredContent, data: result._meta?.data };
  } finally {
    await client.close();
  }
}
const read: ReadSection = async query =>
  (await call('read_manifest', query)).data;

// The standalone preview has no model. Derive editable examples from the
// sections present in this report. Real hosts compose their own OpenUI Lang.
function presets(analysis: {
  available: Section[];
  issues?: { count: number };
  packages?: { multipleVersions: string[] };
}) {
  const has = (s: Section) => analysis.available.includes(s);
  const assets = has('moduleGraph') ? 'Split(Assets(), Modules())' : 'Assets()';
  const blocks: string[] = [];
  if (has('chunkGraph') || has('summary') || has('packageGraph'))
    blocks.push('Summary()');
  if (analysis.issues?.count || !blocks.length) blocks.push('Issues()');
  const multiple = analysis.packages?.multipleVersions.length;
  if (multiple) blocks.push('Packages("multiple")');
  if (has('chunkGraph')) blocks.push(assets);
  else if (has('summary')) blocks.push('Timings()');
  else if (has('packageGraph') && !multiple) blocks.push('Packages()');
  return {
    诊断概览: `root = Report("构建概览与排查线索", [${blocks.join(', ')}])`,
    ...(has('chunkGraph') && {
      '初始 JS': `root = Report("初始 JS 体积分析", [${assets}], "initial")`,
      '异步 JS': `root = Report("异步 JS 体积分析", [${assets}], "async")`,
    }),
    ...(has('packageGraph') && {
      依赖构成: 'root = Report("依赖包体积排名", [Packages()])',
    }),
    ...(has('summary') && {
      构建耗时: 'root = Report("构建耗时分布", [Timings()])',
    }),
    ...(has('errors') && {
      规则诊断: 'root = Report("Rsdoctor 检查结果", [Issues()])',
    }),
  };
}

export default function Page() {
  const [url, setUrl] = useState('');
  const [payload, setPayload] = useState<Payload>();
  const [summary, setSummary] = useState('');
  const [templates, setTemplates] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Section[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [spec, setSpec] = useState('');
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<'dsl' | 'connect'>('connect');
  const dialog = useRef<HTMLDialogElement>(null);
  const show = (mode: 'dsl' | 'connect') => {
    setMode(mode);
    setError('');
    setCopied(false);
    setDraft(payload?.ui ?? '');
    dialog.current?.showModal();
  };
  async function render(manifestUrl: string, ui?: string) {
    setBusy(true);
    setError('');
    try {
      if (!ui) {
        setPayload(undefined);
        setTemplates({});
        setFailed([]);
        const [analysis, catalog] = await Promise.all([
          call('analyze_build', { manifestUrl }),
          call('get_openui_spec'),
        ]);
        const data = JSON.parse(analysis.text);
        const layouts = presets(data);
        setTemplates(layouts);
        setFailed(data.failed);
        setSummary(JSON.stringify(data, null, 2));
        setSpec(catalog.text);
        ui = layouts['诊断概览'];
      }
      const result = await call('render_ui', { manifestUrl, ui });
      setPayload(result.props as Payload);
      dialog.current?.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载报告。');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void render(sample);
  }, []);
  const address = location.origin + endpoint;
  return (
    <div className="preview">
      <div className="top">
        <div className="wrap">
          <div className="logo" aria-hidden>
            <i />
            <i />
            <i />
          </div>
          <strong>Rsdoctor</strong>
          <span className="tag">MCP Apps</span>
          <button className="line" onClick={() => show('connect')}>
            <Plug size={15} />
            连接 MCP
          </button>
        </div>
      </div>
      <main className="wrap">
        <div className="intro">
          <h1>构建分析</h1>
          <button disabled={busy || !payload} onClick={() => show('dsl')}>
            <Code2 size={17} /> OpenUI DSL
          </button>
        </div>
        <form
          onSubmit={e => {
            e.preventDefault();
            void render(url.trim() || sample);
          }}
        >
          <Link2 size={18} />
          <input
            aria-label="Manifest URL"
            value={url}
            onChange={e => setUrl(e.target.value)}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            placeholder="粘贴 manifest.json 地址或 Rsdoctor 分享链接"
          />
          {url && (
            <button
              type="button"
              disabled={busy}
              aria-label="恢复示例"
              onClick={() => {
                setUrl('');
                void render(sample);
              }}
            >
              <X size={15} />
            </button>
          )}
          <button disabled={busy} className="primary">
            {busy ? '读取中' : '分析'}
            <ArrowRight size={15} />
          </button>
        </form>
        <div className="hint">
          <span>
            {payload &&
              (payload.manifestUrl === sample
                ? '示例报告 · 当前应用的生产构建'
                : '当前报告 · ' + new URL(payload.manifestUrl).hostname)}
          </span>
          <span>预览使用可编辑的 DSL 示例，连接宿主后由模型编排。</span>
        </div>
        {error && !dialog.current?.open && <p role="alert">{error}</p>}
        {failed.length > 0 && (
          <p role="alert">
            部分数据加载失败（{failed.join('、')}），已展示其余可用分区。
          </p>
        )}
        {payload && (
          <>
            <div className="tabs">
              {Object.entries(templates).map(([name, ui]) => (
                <button
                  key={name}
                  disabled={busy}
                  aria-pressed={payload.ui === ui}
                  onClick={() => render(payload.manifestUrl, ui)}
                >
                  {name}
                </button>
              ))}
            </div>
            <Report {...payload} read={read} />
            <div className="source">
              单次构建 · JS 统计原始文件体积，不含 Source Map。
              <span>模块和依赖采用 parsedSize。</span>
            </div>
          </>
        )}
      </main>
      <dialog
        ref={dialog}
        aria-labelledby="modal-title"
        onClose={() => setError('')}
      >
        <button
          className="close"
          aria-label="关闭"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} />
        </button>
        {mode === 'connect' ? (
          <>
            <h2 id="modal-title">连接 MCP Apps</h2>
            <p>
              在支持 MCP Apps 的宿主里添加 Streamable HTTP
              服务。跨设备连接时，请使用宿主能访问的服务器 IP 或域名。
            </p>
            <pre>{address}</pre>
            <button
              onClick={async () => {
                await navigator.clipboard.writeText(address);
                setCopied(true);
              }}
            >
              {copied ? <Check size={16} /> : <Copy size={16} />}
              {copied ? '已复制' : '复制地址'}
            </button>
            <h3>试着问宿主</h3>
            <p>
              用 Rsdoctor 分析 {sample}
              ，这个项目构建有什么问题？只展示相关的分析面板。
            </p>
            <p>
              将示例地址换成你的 manifestUrl
              即可分析其他构建。宿主需要支持卡片调用工具。
            </p>
          </>
        ) : (
          <>
            <h2 id="modal-title">OpenUI DSL</h2>
            <p>只编排组件，数据由组件按需加载。</p>
            <textarea
              aria-label="OpenUI DSL"
              rows={5}
              spellCheck={false}
              value={draft}
              onChange={e => setDraft(e.target.value)}
            />
            <details>
              <summary>组件规范 · get_openui_spec</summary>
              <pre>{spec}</pre>
            </details>
            <details>
              <summary>模型可见的摘要 · analyze_build</summary>
              <pre>{summary}</pre>
            </details>
            <div className="submit">
              <button onClick={() => setDraft(payload?.ui ?? '')}>还原</button>
              <button
                className="primary"
                disabled={busy || !draft.trim()}
                onClick={() => render(payload!.manifestUrl, draft)}
              >
                渲染报告
                <ArrowRight size={16} />
              </button>
            </div>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </dialog>
    </div>
  );
}
