import { useId, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Boxes,
  Clock3,
  Database,
  Gauge,
  Package,
  Zap,
} from 'lucide-react';
import { metrics, type Metric } from '../../shared/metrics';
import { useBuilds } from './context';

const icons = {
  build: Clock3,
  compile: Zap,
  cache: Database,
  bundle: Package,
  vendor: Boxes,
  lcp: Gauge,
};
const colors = {
  build: '#6155ef',
  compile: '#ed9146',
  cache: '#12a591',
  lcp: '#6155ef',
  bundle: '#ed9146',
  vendor: '#12a591',
};

export function Delta({ value, metric }: { value: number; metric: Metric }) {
  if (!value) return <span className="muted">持平</span>;
  const positive = value > 0;
  const Arrow = positive ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className={positive === (metric === 'cache') ? 'delta good' : 'delta bad'}
    >
      <Arrow
        size={14}
        strokeWidth={2.5}
        aria-label={positive ? '上升' : '下降'}
      />
      {Math.abs(value).toFixed(1)}%
    </span>
  );
}

function Plot({ metric, mini = false }: { metric: Metric; mini?: boolean }) {
  const { builds, current, select } = useBuilds();
  const [hover, setHover] = useState<number>();
  const fillId = useId();
  const values = builds.map(b => b[metric]);
  const step = Math.max(
    metric === 'lcp' ? 0.1 : 1,
    10 **
      Math.floor(Math.log10((Math.max(...values) - Math.min(...values)) / 2)),
  );
  const min =
    metric === 'cache' ? 0 : Math.floor(Math.min(...values) / step) * step;
  const tick =
    metric === 'cache'
      ? 25
      : Math.ceil((Math.max(...values) - min) / (4 * step)) * step || step;
  const x = (i: number) => (i * 100) / (values.length - 1);
  const y = (value: number) => 100 - ((value - min) / (4 * tick)) * 100;
  const line = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
  const color = mini ? colors[metric] : '#6155ef';

  return (
    <div className={mini ? 'spark' : 'plot'} style={{ color }}>
      {!mini &&
        [0, 1, 2, 3, 4].map(i => (
          <div key={i} className="grid-line" style={{ bottom: i * 25 + '%' }}>
            <span>{Number((min + i * tick).toFixed(2))}</span>
          </div>
        ))}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id={fillId} x2="0" y2="1">
            <stop stopColor={color} stopOpacity=".22" />
            <stop offset="1" stopColor={color} stopOpacity=".01" />
          </linearGradient>
        </defs>
        <polygon points={`0,100 ${line} 100,100`} fill={`url(#${fillId})`} />
        <polyline
          points={line}
          fill="none"
          stroke={color}
          strokeWidth={mini ? 2 : 2.6}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {!mini &&
        builds.map((row, i) => (
          <button
            className="point"
            key={row.id}
            aria-pressed={row === current}
            style={{ left: x(i) + '%', width: x(1) + '%' }}
            aria-label={`选择构建 #${row.id}，${values[i]} ${metrics[metric].unit}`}
            onClick={() => select(row)}
            onFocus={() => setHover(i)}
            onBlur={() => setHover(undefined)}
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(undefined)}
          >
            <span className="dot" style={{ top: y(values[i]) + '%' }} />
            {hover === i && (
              <span
                className="tip"
                style={{ transform: 'translateX(-' + x(i) + '%)' }}
              >
                #{row.id} · {values[i]} {metrics[metric].unit}
              </span>
            )}
            <span className="date">{row.date}</span>
          </button>
        ))}
    </div>
  );
}

export function MetricCards({ items }: { items: Metric[] }) {
  const { builds, current } = useBuilds();
  return (
    <div className="metrics">
      {items.map((key, i) => {
        const Icon = icons[key];
        return (
          <section className="panel metric" key={i}>
            <div className="metric-name">
              <span
                style={{
                  color: colors[key],
                  backgroundColor: colors[key] + '15',
                }}
              >
                <Icon size={17} />
              </span>
              {metrics[key].label}
            </div>
            <div className="metric-number">
              {current[key]}
              <small>{metrics[key].unit}</small>
            </div>
            <div className="metric-foot">
              <Delta
                metric={key}
                value={(current[key] / builds[0][key] - 1) * 100}
              />
              较 #{builds[0].id}
            </div>
            <Plot metric={key} mini />
          </section>
        );
      })}
    </div>
  );
}

export function TrendChart({ metric }: { metric: Metric }) {
  const { current } = useBuilds();
  return (
    <section className="panel trend">
      <header>
        <h2>
          {metrics[metric].label}趋势 <small>({metrics[metric].unit})</small>
        </h2>
        <span className="legend">
          #{current.id} · {current[metric]} {metrics[metric].unit}
        </span>
      </header>
      <Plot metric={metric} />
    </section>
  );
}

export function BreakdownChart({ group }: { group: 'stages' | 'modules' }) {
  const { current } = useBuilds();
  const stages = group === 'stages';
  const unit = stages ? 's' : 'KB';
  const total = stages ? current.build : current.bundle;
  const entries = Object.entries(current[group]).sort((a, b) => b[1] - a[1]);
  return (
    <section className="panel breakdown">
      <header>
        <h2>{stages ? '构建阶段耗时' : '首屏 JS 构成'}</h2>
        <span>#{current.id}</span>
      </header>
      {entries.map(([label, value], i) => (
        <div key={label}>
          <div className="bar-label">
            {label}
            <strong>
              {value} {unit}
            </strong>
            <span>{((value / total) * 100).toFixed(1)}%</span>
          </div>
          <div className="track">
            <div
              style={{
                width: (value / total) * 100 + '%',
                background: ['#6155ef', '#9390fa', '#b0affb', '#cac9fc'][i],
              }}
            />
          </div>
        </div>
      ))}
    </section>
  );
}
