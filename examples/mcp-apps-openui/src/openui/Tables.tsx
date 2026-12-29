import { useState } from 'react';
import { ChevronDown, GitCommitHorizontal } from 'lucide-react';
import { metrics, type Metric, type Build } from '../../shared/metrics';
import { useBuilds } from './context';
import { Delta } from './Charts';

export function Comparison({ items }: { items: Metric[] }) {
  const { builds, current } = useBuilds();
  const base = builds[0];
  return (
    <section className="panel">
      <header>
        <h2>指标对比</h2>
      </header>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>指标</th>
              <th>#{base.id}</th>
              <th>#{current.id}</th>
              <th>相对变化</th>
            </tr>
          </thead>
          <tbody>
            {items.map((key, i) => (
              <tr key={i}>
                <td>{metrics[key].label}</td>
                <td>
                  {base[key]} {metrics[key].unit}
                </td>
                <td>
                  {current[key]} {metrics[key].unit}
                </td>
                <td>
                  <Delta
                    metric={key}
                    value={(current[key] / base[key] - 1) * 100}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Change({
  row,
  previous,
  metric,
}: {
  row: Build;
  previous?: Build;
  metric: Metric;
}) {
  const { select, readLog } = useBuilds();
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState('');
  async function toggle() {
    setOpen(!open);
    if (open) return;
    select(row);
    try {
      setLog(await readLog(row.id));
    } catch {
      setLog('无法获取构建日志，请确认宿主支持工具调用后重试。');
    }
  }
  return (
    <tbody>
      <tr>
        <td>
          <button aria-expanded={open} onClick={toggle}>
            <ChevronDown size={15} />#{row.id}
          </button>
        </td>
        <td>{row.date}</td>
        <td>
          <code>
            <GitCommitHorizontal size={16} /> {row.hash}
          </code>
        </td>
        <td>{row.change}</td>
        <td>
          {row[metric]} {metrics[metric].unit}
        </td>
        <td>
          {previous ? (
            <Delta
              metric={metric}
              value={(row[metric] / previous[metric] - 1) * 100}
            />
          ) : (
            '—'
          )}
        </td>
      </tr>
      {open && (
        <tr>
          <td colSpan={6}>
            <pre role="status">{log || '正在读取日志…'}</pre>
          </td>
        </tr>
      )}
    </tbody>
  );
}

export function CommitHistory({ metric }: { metric: Metric }) {
  const { builds } = useBuilds();
  const [all, setAll] = useState(false);
  const rows = builds
    .map((row, i) => ({ row, previous: builds[i - 1] }))
    .reverse();
  return (
    <section className="panel commits">
      <header>
        <h2>构建记录</h2>
        <button onClick={() => setAll(!all)}>
          {all ? '收起' : `查看全部 ${builds.length} 次`}
        </button>
      </header>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>构建编号</th>
              <th>日期</th>
              <th>提交</th>
              <th>变更内容</th>
              <th>{metrics[metric].label}</th>
              <th>较上次</th>
            </tr>
          </thead>
          {(all ? rows : rows.slice(0, 5)).map(item => (
            <Change key={item.row.id} {...item} metric={metric} />
          ))}
        </table>
      </div>
    </section>
  );
}
