import { useEffect, useRef, useState } from 'react';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  Activity,
  ArrowRight,
  Box,
  Braces,
  Check,
  CircleGauge,
  Copy,
  Database,
  GitBranch,
  Plug,
  Timer,
  X,
} from 'lucide-react';
import { examples } from '../../shared/examples';
import { ReportView, type ReportData } from '../openui/Report';
import './page.css';

const tabs = [Timer, CircleGauge, Box];

async function call(name: string, args: Record<string, unknown> = {}) {
  const client = new Client(
    { name: 'pulse-preview', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/api/mcp', location.origin)),
    );
    const result = await client.callTool({ name, arguments: args });
    const text =
      result.content[0]?.type === 'text' ? result.content[0].text : '';
    if (result.isError) throw new Error(text);
    return { text, data: result.structuredContent };
  } finally {
    await client.close();
  }
}

function Connect() {
  const [copied, setCopied] = useState(false);
  const endpoint = location.origin + '/api/mcp';
  return (
    <>
      <h2>连接 MCP</h2>
      <p>
        在支持 MCP Apps 的宿主中添加 Streamable HTTP
        服务，让宿主模型按问题组合报告。
      </p>
      <div className="endpoint">
        <code>{endpoint}</code>
        <button
          aria-label="复制 MCP 地址"
          onClick={async () => {
            await navigator.clipboard.writeText(endpoint);
            setCopied(true);
          }}
        >
          {copied ? <Check /> : <Copy />}
        </button>
      </div>
      <h3>试着问宿主</h3>
      <p>
        “用 Pulse 查一下最近的构建记录。找出缓存命中率下降最多的那次，用 OpenUI
        把缓存趋势和编译耗时趋势并排展示，下面列出提交记录。”
      </p>
      <p>
        本页使用可编辑的示例 DSL。接入宿主后，模型可调用{' '}
        <code>get_openui_spec</code> 获取组件签名，再调用 <code>render_ui</code>{' '}
        生成卡片。
      </p>
    </>
  );
}

export default function Page() {
  const [active, setActive] = useState(0);
  const [report, setReport] = useState<ReportData>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [spec, setSpec] = useState('');
  const [editing, setEditing] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);

  async function render(ui: string, tab: number) {
    setBusy(true);
    setError('');
    try {
      const { data } = await call('render_ui', { ui });
      setReport(data as ReportData);
      setActive(tab);
      dialog.current?.close();
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成报告失败');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void render(examples[0].ui, 0);
  }, []);

  function open(editor: boolean) {
    setEditing(editor);
    setError('');
    if (editor) {
      setDraft(report?.ui ?? '');
      void call('get_openui_spec')
        .then(({ text }) => setSpec(text))
        .catch(() => setSpec('获取规范失败，请重新打开编辑器。'));
    }
    dialog.current?.showModal();
  }

  return (
    <>
      <div className="topbar">
        <div className="wrap">
          <div className="brand">
            <Activity size={23} strokeWidth={2.6} />
          </div>
          <strong>Pulse</strong>
          <span className="repo">storefront-web</span>
          <span className="branch">
            <GitBranch /> main
          </span>
          <span className="mock">
            <Database /> 模拟数据
          </span>
          <button className="action" onClick={() => open(false)}>
            <Plug />
            连接 MCP
          </button>
        </div>
      </div>
      <main className="wrap">
        <nav aria-label="示例报告">
          {examples.map(({ label, ui }, i) => {
            const Icon = tabs[i];
            return (
              <button
                key={label}
                disabled={busy}
                aria-pressed={report?.ui === ui}
                onClick={() => render(ui, i)}
              >
                <Icon />
                {label}
              </button>
            );
          })}
          <button
            className="action"
            disabled={busy || !report}
            onClick={() => open(true)}
          >
            <Braces /> 编辑 DSL
          </button>
        </nav>
        {error && !dialog.current?.open && <p role="alert">{error}</p>}
        {report ? (
          <ReportView
            key={report.ui}
            {...report}
            readLog={async id => (await call('get_build_log', { id })).text}
          />
        ) : (
          busy && <p role="status">正在加载构建记录…</p>
        )}
      </main>
      <dialog
        ref={dialog}
        aria-label={editing ? '编辑 OpenUI DSL' : '连接 MCP'}
        onClose={() => setError('')}
      >
        <button
          className="close"
          aria-label="关闭"
          onClick={() => dialog.current?.close()}
        >
          <X />
        </button>
        {editing ? (
          <>
            <h2>编辑 OpenUI DSL</h2>
            <p>
              这里预填了示例代码。修改组件或指标后，通过 MCP 工具{' '}
              <code>render_ui</code> 校验并渲染。
            </p>
            <textarea
              spellCheck={false}
              aria-label="OpenUI DSL"
              value={draft}
              onChange={e => setDraft(e.target.value)}
            />
            <details>
              <summary>组件规范 · get_openui_spec</summary>
              <pre>{spec || '正在加载…'}</pre>
            </details>
            {error && <p role="alert">{error}</p>}
            <footer>
              <button onClick={() => setDraft(examples[active].ui)}>
                恢复示例
              </button>
              <button
                className="action primary"
                disabled={busy || !draft.trim()}
                onClick={() => render(draft, active)}
              >
                渲染报告 <ArrowRight />
              </button>
            </footer>
          </>
        ) : (
          <Connect />
        )}
      </dialog>
    </>
  );
}
