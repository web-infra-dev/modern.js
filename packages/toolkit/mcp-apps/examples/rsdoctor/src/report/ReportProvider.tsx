import { createContext, use, useEffect, useState, type ReactNode } from 'react';
import {
  ReportError,
  type Query,
  type Scope,
  type Section,
} from '../../shared/report';
import { fetchReport } from './data';

type Reader = Awaited<ReturnType<typeof fetchReport>>;
const ReportData = createContext<Reader | null>(null);

// Keep one parsed document for the lifetime of this card, across DSL changes.
// The parent keys this provider by the complete URL, including signed queries.
export function ReportProvider({
  dataUrl,
  children,
}: {
  dataUrl: string;
  children: ReactNode;
}) {
  const [reader, setReader] = useState<Reader>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(30_000),
    ]);
    fetchReport(dataUrl, signal)
      .then(read => {
        if (!controller.signal.aborted) setReader(() => read);
      })
      .catch(err => {
        if (!controller.signal.aborted)
          setError(
            err instanceof ReportError
              ? err.message
              : '浏览器无法直接读取报告，请检查链接有效期、跨域访问（CORS）和宿主连接权限（CSP）。',
          );
      });
    return () => controller.abort();
  }, [dataUrl, attempt]);
  if (error)
    return (
      <p role="alert">
        {error}{' '}
        <button
          type="button"
          onClick={() => {
            setError('');
            retry(n => n + 1);
          }}
        >
          重试
        </button>
      </p>
    );
  if (!reader) return <p role="status">正在读取 rsdoctor-data.json…</p>;
  return <ReportData.Provider value={reader}>{children}</ReportData.Provider>;
}

const Selection = createContext<{
  scope: Scope;
  asset?: string;
  selected?: string;
  select: (name: string) => void;
} | null>(null);

export function AssetSelection({
  scope,
  asset,
  children,
}: {
  scope: Scope;
  asset?: string;
  children: ReactNode;
}) {
  const [selected, select] = useState<string>();
  return (
    <Selection.Provider value={{ scope, asset, selected, select }}>
      {children}
    </Selection.Provider>
  );
}

export function useSection<K extends Section>(
  section: K,
  options?: Omit<Query, 'section'>,
) {
  const read = use(ReportData)!;
  return read(section, options);
}

export function useAssets() {
  const { scope, asset, selected, select } = use(Selection)!;
  const { data, error } = useSection('chunkGraph', { scope, asset });
  const rows = data?.rows ?? [];
  return {
    data,
    rows,
    error,
    scope,
    select,
    current: selected ?? asset ?? rows[0]?.name,
  };
}
