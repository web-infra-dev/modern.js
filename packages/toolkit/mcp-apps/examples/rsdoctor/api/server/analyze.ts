import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInProcessRsdoctorCliToolExecutor } from '@rsdoctor/agent-cli';
import { z } from 'zod';
import {
  chunkGraph,
  indexAssets,
  packageGraph,
  readIssues,
  rankPackages,
  readTimings,
} from '../../shared/data';
import {
  ReportError,
  sections,
  type Item,
  type Section,
} from '../../shared/report';
import { sampleData } from './sample';
import { downloadReport } from './source';

const cli = createInProcessRsdoctorCliToolExecutor();
const result = z.object({ ok: z.literal(true), data: z.unknown() });
const optimization = z.object({
  largeChunks: z.object({
    data: z
      .object({
        oversized: z.array(z.object({ name: z.string(), size: z.number() })),
      })
      .optional(),
  }),
  similarPackages: z.object({
    data: z
      .object({ similarPackages: z.array(z.array(z.string())) })
      .optional(),
  }),
});

function rank(rows: Item[]) {
  return rows
    .slice(0, 3)
    .map(r => ({ name: r.name.slice(0, 256), bytes: r.bytes }));
}

export async function analyze(dataUrl: string, sampleUrl: string) {
  const data: Record<string, unknown> =
    dataUrl === sampleUrl ? await sampleData() : await downloadReport(dataUrl);

  // The CLI accepts a file path. Pass just the embedded compiler's analysis
  // inputs, never the report's file references, module sources or config.
  const dir = await mkdtemp(join(tmpdir(), 'rsdoctor-'));
  const dataFile = join(dir, 'rsdoctor-data.json');
  const run = async (toolName: string) =>
    result.parse(await cli.execute({ toolName, dataFile, input: {} })).data;

  const failed: Section[] = [];
  async function optional<T>(key: Section, read: () => T | Promise<T>) {
    if (data[key] == null) return;
    try {
      return await read();
    } catch {
      failed.push(key);
    }
  }

  try {
    const graph = await optional('chunkGraph', () =>
      chunkGraph.parse(data.chunkGraph),
    );
    const packages = await optional('packageGraph', () =>
      packageGraph.parse(data.packageGraph),
    );
    const assets = graph && indexAssets(graph);
    const deps = packages && rankPackages(packages);
    const { summary, errors } = data;
    await writeFile(
      dataFile,
      JSON.stringify({
        data: { summary, errors, chunkGraph: graph, packageGraph: packages },
      }),
      { mode: 0o600 },
    );
    const timing = await optional('summary', async () =>
      readTimings(await run('build_summary')),
    );
    const alerts = await optional('errors', async () =>
      readIssues(await run('errors_list')),
    );
    if (!assets && !deps && !timing && !alerts)
      throw new ReportError(
        '没有可分析的构建数据，请检查 rsdoctor-data.json 格式。',
      );

    // The CLI compares every chunk with all assets. Keep the basic metrics
    // available even when a report is too large for this optional pass.
    let hints: z.infer<typeof optimization> | undefined;
    if (graph && graph.chunks.length * graph.assets.length <= 5_000_000) {
      hints = await run('bundle_optimize')
        .then(value => optimization.parse(value))
        .catch(() => undefined);
    }
    const overview = assets?.select({});
    return {
      available: sections.filter(k => {
        if (k === 'moduleGraph')
          return (
            !!assets &&
            Array.isArray(
              (data.moduleGraph as { modules?: unknown } | undefined)?.modules,
            )
          );
        return data[k] != null && !failed.includes(k);
      }),
      failed,
      js: assets &&
        overview && {
          count: overview.count,
          bytes: overview.bytes,
          initialBytes: overview.initialBytes,
          unclassified: overview.unclassified,
          largest: rank(overview.rows),
          largestInitial: rank(assets.select({ scope: 'initial' }).rows),
          largestAsync: rank(assets.select({ scope: 'async' }).rows),
          oversizedChunks: hints?.largeChunks.data?.oversized
            .sort((a, b) => b.size - a.size)
            .slice(0, 3)
            .map(c => ({ name: c.name.slice(0, 128), bytes: c.size })),
        },
      packages: deps && {
        count: deps.count,
        largest: rank(deps.rows),
        multipleVersions: [
          ...new Set(deps.multiple.map(p => p.name.slice(0, 128))),
        ].slice(0, 5),
        similar: hints?.similarPackages.data?.similarPackages
          .slice(0, 3)
          .map(group => group.slice(0, 5).map(name => name.slice(0, 128))),
      },
      durationMs: timing?.duration,
      stages: timing?.timings
        .slice(0, 6)
        .map(t => ({ name: t.name.slice(0, 100), ms: t.ms })),
      issues: alerts && {
        count: alerts.length,
        examples: alerts.slice(0, 6).map(i => ({
          code: i.code.slice(0, 32),
          level: i.level.slice(0, 16),
          title: i.title.slice(0, 160),
          description: i.description?.trim().slice(0, 240).split('\n')[0],
        })),
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
