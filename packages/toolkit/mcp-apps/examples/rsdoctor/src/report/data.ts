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
  samplePath,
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
  const url = new URL(dataUrl);
  // ngrok free domains return an HTML interstitial to browser clients.
  // Only the demo endpoint opts into this extra CORS request header.
  const sampleTunnel =
    url.hostname.endsWith('.ngrok-free.dev') && url.pathname === samplePath;
  const response = await fetch(url, {
    headers: sampleTunnel ? { 'ngrok-skip-browser-warning': '1' } : undefined,
    signal,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!response.ok || !response.body)
    throw new ReportError('报告请求失败，HTTP ' + response.status);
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
