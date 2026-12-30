import {
  bySize,
  chunkGraph,
  packageGraph,
  readIssues,
  moduleName,
  indexAssets,
  moduleGraph,
  parseReport,
  rankPackages,
  readTimings,
} from '../../shared/data';
import {
  maxBytes,
  reportPath,
  ReportError,
  type Data,
  type Focus,
  type Item,
  type Query,
  type Section,
} from '../../shared/report';

function indexModules(value: unknown) {
  const { modules } = moduleGraph.parse(value);
  // Rsdoctor ModuleKind.Concatenation wraps constituent modules. Don't rank it twice.
  const lookup = new Map(modules.filter(m => m.kind !== 1).map(m => [m.id, m]));

  return (asset: string, ids: Set<string>): Focus => {
    const items: Item[] = [];
    for (const id of ids) {
      const m = lookup.get(id);
      if (!m?.size?.parsedSize) continue;
      const name = moduleName(m.path);
      items.push({ name, bytes: m.size.parsedSize });
    }
    return {
      asset,
      count: items.length,
      modules: items.sort(bySize).slice(0, 10),
    };
  };
}

export async function fetchReport(dataUrl: string, signal: AbortSignal) {
  // Inline cards receive the public endpoint at resources/read. The
  // standalone preview can resolve the same route against its own origin.
  const endpoint = new URL(
    document.querySelector<HTMLMetaElement>('meta[name="rsdoctor-report"]')
      ?.content ?? reportPath,
    location.href,
  );
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (endpoint.hostname.endsWith('.ngrok-free.dev'))
    headers.set('ngrok-skip-browser-warning', '1');
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({ dataUrl }),
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok || !response.body) {
    const result = await response.json().catch(() => null);
    throw new ReportError(
      typeof result?.error === 'string'
        ? result.error
        : '报告请求失败，HTTP ' + response.status,
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new ReportError('报告超过 128 MiB。');
    }
    text += decoder.decode(value, { stream: true });
  }
  return createReader(parseReport(text + decoder.decode()));
}

type Result<T> = { data: T; error?: never } | { error: string; data?: never };

function createReader(data: Record<string, unknown>) {
  let chunks: ReturnType<typeof indexAssets> | undefined;
  let modules: ReturnType<typeof indexModules> | undefined;
  const assets = () =>
    (chunks ??= indexAssets(chunkGraph.parse(data.chunkGraph)));
  function project(
    section: Section,
    options: Omit<Query, 'section'>,
  ): Data[Section] {
    if (data[section] == null)
      throw new ReportError('这份报告未采集 ' + section + '。');
    switch (section) {
      case 'chunkGraph':
        return assets().select(options);
      case 'moduleGraph': {
        if (!options.asset) throw new ReportError('请选择 JS 产物。');
        modules ??= indexModules(data.moduleGraph);
        return modules(options.asset, assets().ids(options.asset));
      }
      case 'packageGraph':
        return rankPackages(packageGraph.parse(data.packageGraph));
      case 'summary':
        return readTimings(data.summary);
      case 'errors': {
        const rows = readIssues(data.errors);
        return { count: rows.length, rows: rows.slice(0, 30) };
      }
    }
  }
  const cache = new Map<string, Result<Data[Section]>>();
  return <K extends Section>(
    section: K,
    options: Omit<Query, 'section'> = {},
  ) => {
    const key = JSON.stringify([section, options.scope, options.asset]);
    let result = cache.get(key);
    if (!result) {
      try {
        result = { data: project(section, options) };
      } catch (err) {
        result = {
          error:
            err instanceof ReportError
              ? err.message
              : '无法解析报告分区 ' + section + '。',
        };
      }
      cache.set(key, result);
    }
    return result as Result<Data[K]>;
  };
}
