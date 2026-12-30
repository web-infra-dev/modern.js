import { Summary } from '@rsdoctor/shared/common-browser';
import { z } from 'zod';
import type {
  Asset,
  Data,
  Focus,
  Item,
  Query,
  Section,
} from '../../shared/report';
import { openSource, ReportError, sourceUrl } from './source';

const id = z.union([z.number(), z.string()]).transform(String);
const size = z.number().finite().nonnegative();
const parsed = z.object({ parsedSize: size.optional() }).optional();
const graph = z.object({
  assets: z.array(
    z.object({ path: z.string(), size, chunks: z.array(id).default([]) }),
  ),
  chunks: z.array(
    z.object({
      id,
      initial: z.boolean().optional(),
      modules: z.array(id).default([]),
      assets: z.array(z.string()).default([]),
    }),
  ),
});
const moduleGraph = z.object({
  modules: z.array(
    z.object({
      id,
      path: z.string(),
      kind: z.number().optional(),
      size: parsed,
    }),
  ),
});
const packageGraph = z.object({
  packages: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      size: parsed,
    }),
  ),
});
const summary = z.object({
  costs: z.array(z.object({ name: z.string(), costs: size })),
});

const errors = z.array(
  z.object({
    code: z.string().default(''),
    level: z.string().default('warn'),
    title: z.string(),
    description: z.string().optional(),
  }),
);
const bySize = (a: Item, b: Item) =>
  b.bytes - a.bytes || a.name.localeCompare(b.name);
const total = (rows: Item[]) => rows.reduce((sum, r) => sum + r.bytes, 0);

function indexAssets(value: unknown) {
  const { assets, chunks } = graph.parse(value);
  const owners = new Map<string, typeof chunks>();
  const byId = new Map(chunks.map(c => [c.id, c]));
  for (const chunk of chunks) {
    for (const file of chunk.assets) {
      const group = owners.get(file) ?? [];
      group.push(chunk);
      owners.set(file, group);
    }
  }
  const js: Asset[] = [];
  for (const a of assets) {
    if (!/\.[cm]?js$/i.test(a.path)) continue;
    const linked =
      owners.get(a.path) ?? a.chunks.flatMap(id => byId.get(id) ?? []);
    owners.set(a.path, linked);
    const initial = linked.some(c => c.initial)
      ? true
      : linked.length && linked.every(c => c.initial === false)
        ? false
        : null;
    js.push({ name: a.path, bytes: a.size, initial });
  }
  js.sort(bySize);

  const totals = {
    count: js.length,
    bytes: total(js),
    initialBytes: total(js.filter(a => a.initial)),
    unclassified: js.filter(a => a.initial === null).length,
  };
  function select({ scope = 'all', asset }: Partial<Query>) {
    const rows = js.filter(
      a => scope === 'all' || a.initial === (scope === 'initial'),
    );
    const visible = rows.slice(0, 12);
    if (asset && !visible.some(a => a.name === asset)) {
      const match = rows.find(a => a.name === asset);
      if (!match)
        throw new ReportError(
          '该范围没有指定的 JS 产物，请核对分析结果中的文件名。',
        );
      visible[11] = match;
    }
    return { ...totals, rows: visible };
  }
  function ids(asset: string) {
    if (!js.some(a => a.name === asset))
      throw new ReportError('找不到该 JS 产物。');
    return new Set(owners.get(asset)?.flatMap(c => c.modules));
  }
  return { select, ids };
}

function rankPackages(value: unknown) {
  // Older normal reports encode absent graphs as [].
  const { packages } = packageGraph.parse(
    Array.isArray(value) && !value.length ? { packages: [] } : value,
  );
  const versions = new Map<string, Set<string>>();
  for (const p of packages) {
    if (!p.size?.parsedSize) continue;
    const set = versions.get(p.name) ?? new Set();
    set.add(p.version);
    versions.set(p.name, set);
  }
  const ranked = packages
    .flatMap(p =>
      p.size?.parsedSize
        ? [
            {
              name: p.name,
              version: p.version,
              bytes: p.size.parsedSize,
              versions: versions.get(p.name)!.size,
            },
          ]
        : [],
    )
    .sort(bySize);

  return {
    count: packages.length,
    rows: ranked.slice(0, 12),
    multiple: ranked.filter(p => p.versions > 1).slice(0, 12),
  };
}

function indexModules(value: unknown) {
  const { modules } = moduleGraph.parse(
    Array.isArray(value) && !value.length ? { modules: [] } : value,
  );
  // Rsdoctor ModuleKind.Concatenation wraps constituent modules. Don't rank it twice.
  const lookup = new Map(modules.filter(m => m.kind !== 1).map(m => [m.id, m]));

  return (asset: string, ids: Set<string>): Focus => {
    const items: Item[] = [];
    for (const id of ids) {
      const m = lookup.get(id);
      if (!m?.size?.parsedSize) continue;
      const parts = m.path
        .replaceAll('\\', '/')
        .split(/[?#]/)[0]
        .split('/node_modules/');
      const name =
        parts.length > 1 ? parts.at(-1)! : parts[0].split('/').pop()!;
      items.push({ name, bytes: m.size.parsedSize });
    }
    return {
      asset,
      count: items.length,
      modules: items.sort(bySize).slice(0, 10),
    };
  };
}

function readTimings(value: unknown) {
  const timings = summary
    .parse(value)
    .costs.map(t => ({ name: t.name, ms: t.costs }));
  const { Bootstrap, Compile, Done } = Summary.SummaryCostsDataName;
  const stages = [Bootstrap, Compile, Done];
  const costs = stages.map(name => timings.find(t => t.name === name)?.ms);
  const duration = costs.every(x => x !== undefined)
    ? costs.reduce((a, b) => a + b, 0)
    : null;

  return { timings, duration };
}

// Keep only projections, and share in-flight work across tool calls. A failed
// section is retried independently without invalidating the other panels.
function lazy<T>(fn: () => Promise<T>) {
  let task: Promise<T> | undefined;
  return () =>
    (task ??= fn().catch(err => {
      task = undefined;
      throw err;
    }));
}

async function createReport(url: string) {
  const { read, available } = await openSource(url);
  const chunks = lazy(async () => indexAssets(await read('chunkGraph')));
  const modules = lazy(async () => indexModules(await read('moduleGraph')));
  const packages = lazy(async () => rankPackages(await read('packageGraph')));
  const times = lazy(async () => readTimings(await read('summary')));
  const issues = lazy(async () => {
    const rows = errors
      .parse(await read('errors'))
      .sort(
        (a, b) => Number(b.level === 'error') - Number(a.level === 'error'),
      );
    return { count: rows.length, rows: rows.slice(0, 30) };
  });

  async function query(q: Query): Promise<Data[Section]> {
    if (!available.includes(q.section))
      throw new ReportError(`这份报告未采集 ${q.section}。`);
    switch (q.section) {
      case 'errors':
        return issues();
      case 'packageGraph':
        return packages();
      case 'summary':
        return times();
      case 'chunkGraph':
        return (await chunks()).select(q);
      case 'moduleGraph': {
        if (!q.asset) throw new ReportError('请选择 JS 产物。');
        const ids = (await chunks()).ids(q.asset);
        return (await modules())(q.asset, ids);
      }
    }
  }

  async function analyze() {
    const missing: Section[] = [];
    let reason: ReportError | undefined;
    async function optional<T>(key: Section, fn: () => Promise<T>) {
      if (!available.includes(key)) return;
      try {
        return await fn();
      } catch (err) {
        missing.push(key);
        if (err instanceof ReportError) reason = err;
      }
    }
    const [assets, deps, timing, alerts] = await Promise.all([
      optional('chunkGraph', chunks),
      optional('packageGraph', packages),
      optional('summary', times),
      optional('errors', issues),
    ]);
    if (!assets && !deps && !timing && !alerts)
      throw (
        reason ??
        new ReportError(
          '没有可读的分析分片。请检查分片地址、访问权限及报告格式。',
        )
      );
    const overview = assets?.select({});
    const rank = (rows?: Item[]) =>
      rows
        ?.slice(0, 3)
        .map(r => ({ name: r.name.slice(0, 256), bytes: r.bytes }));
    return {
      available: available.filter(s => !missing.includes(s)),
      failed: missing,
      js: overview && {
        count: overview.count,
        bytes: overview.bytes,
        initialBytes: overview.initialBytes,
        unclassified: overview.unclassified,
        largest: rank(overview.rows),
        largestInitial: rank(assets?.select({ scope: 'initial' }).rows),
        largestAsync: rank(assets?.select({ scope: 'async' }).rows),
      },
      packages: deps && {
        count: deps.count,
        largest: rank(deps.rows),
        multipleVersions: [
          ...new Set(deps.multiple.map(p => p.name.slice(0, 128))),
        ].slice(0, 5),
      },
      durationMs: timing?.duration,
      stages: timing?.timings
        .slice(0, 6)
        .map(t => ({ name: t.name.slice(0, 100), ms: t.ms })),
      issues: alerts && {
        count: alerts.count,
        examples: alerts.rows.slice(0, 6).map(i => ({
          code: i.code.slice(0, 32),
          level: i.level.slice(0, 16),
          title: i.title.slice(0, 160),
        })),
      },
    };
  }
  return { analyze, query };
}

const reports = new Map<
  string,
  { expires: number; task: ReturnType<typeof createReport> }
>();
export function getReport(input: string) {
  const url = sourceUrl(input);
  const now = Date.now();
  for (const [key, entry] of reports)
    if (entry.expires <= now) reports.delete(key);
  const hit = reports.get(url);
  if (hit) return hit.task;
  if (reports.size >= 4) reports.delete(reports.keys().next().value!);
  const task = createReport(url);
  reports.set(url, { expires: now + 10 * 60_000, task });
  task.catch(() => {
    if (reports.get(url)?.task === task) reports.delete(url);
  });
  return task;
}
