import { z } from 'zod';
import {
  ReportError,
  sections,
  type Asset,
  type Item,
  type Query,
} from './report';

const documentSchema = z.object({
  data: z.object({
    chunkGraph: z.unknown().optional(),
    moduleGraph: z.unknown().optional(),
    packageGraph: z.unknown().optional(),
    summary: z.unknown().optional(),
    errors: z.unknown().optional(),
  }),
});

export function parseReport(text: string) {
  try {
    // Read the embedded report only. Never resolve series[].dataFile on disk.
    const { data } = documentSchema.parse(JSON.parse(text));
    if (
      sections.some(k =>
        k === 'errors'
          ? Array.isArray(data.errors) &&
            data.errors.every(item => item && typeof item === 'object')
          : data[k] && typeof data[k] === 'object' && !Array.isArray(data[k]),
      )
    )
      return data;
  } catch {
    // HTML login pages and invalid JSON should have the same actionable error.
  }
  throw new ReportError(
    '请提供单个编译器的 rsdoctor-data.json 直链，文件需包含内嵌的构建数据。',
  );
}

const id = z.union([z.number(), z.string()]).transform(String);
const size = z.number().finite().nonnegative();
const parsed = z.object({ parsedSize: size.optional() }).optional();
export const chunkGraph = z.object({
  assets: z.array(
    z.object({ path: z.string(), size, chunks: z.array(id).default([]) }),
  ),
  chunks: z.array(
    z.object({
      id,
      name: z.string().optional(),
      initial: z.boolean().optional(),
      modules: z.array(id).default([]),
      assets: z.array(z.string()).default([]),
    }),
  ),
});
export const moduleGraph = z.object({
  modules: z.array(
    z.object({
      id,
      path: z.string(),
      kind: z.number().optional(),
      size: parsed,
    }),
  ),
});
export const packageGraph = z.object({
  packages: z.array(
    z.object({
      name: z.string(),
      version: z.string(),
      size: parsed,
    }),
  ),
});
export const summary = z.object({
  costs: z.array(z.object({ name: z.string(), costs: size })),
});

export const errors = z.array(
  z.object({
    code: z.string().default(''),
    level: z.string().default('warn'),
    title: z.string(),
    description: z.string().optional(),
  }),
);
export function readIssues(value: unknown) {
  const rows = errors.parse(value);
  for (const issue of rows) {
    if (
      issue.title === 'UNKNOWN_ERROR' &&
      issue.description?.includes('asset size limit:')
    ) {
      issue.title = '产物体积超出构建预算';
    }
  }
  return rows.sort(
    (a, b) => Number(b.level === 'error') - Number(a.level === 'error'),
  );
}

export function moduleName(path: string) {
  const file = path.replaceAll('\\', '/').split(/[?#]/)[0];
  const parts = file.split('/node_modules/');
  if (parts.length > 1) return parts.at(-1)!;
  return /^(?:[a-z]:)?\//i.test(file) ? file.split('/').pop()! : file;
}

export const bySize = (a: Item, b: Item) =>
  b.bytes - a.bytes || a.name.localeCompare(b.name);
const total = (rows: Item[]) => rows.reduce((sum, r) => sum + r.bytes, 0);

export function indexAssets({ assets, chunks }: z.infer<typeof chunkGraph>) {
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

export function rankPackages({ packages }: z.infer<typeof packageGraph>) {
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

export function readTimings(value: unknown) {
  const timings = summary
    .parse(value)
    .costs.map(t => ({ name: t.name, ms: t.costs }));
  // Minification is nested in the compile phase.
  const stages = [
    'bootstrap->beforeCompile',
    'beforeCompile->afterCompile',
    'afterCompile->done',
  ];
  const costs = stages.map(name => timings.find(t => t.name === name)?.ms);
  const duration = costs.every(x => x !== undefined)
    ? costs.reduce((a, b) => a + b, 0)
    : null;

  return { timings, duration };
}
