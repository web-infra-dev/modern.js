#!/usr/bin/env node
// Usage: node analyze.mjs <resource-stages.json> <records.json>
// records.json: a report object or an array of reports from window.__MODERN_RS__.report()
// Both must come from the same build: chunk ids change between builds.
import { readFileSync } from 'node:fs';

const [stagesFile, recordsFile] = process.argv.slice(2);
if (!stagesFile || !recordsFile) {
  console.error(
    'Usage: node analyze.mjs <resource-stages.json> <records.json>',
  );
  process.exit(1);
}
const stages = JSON.parse(readFileSync(stagesFile, 'utf-8'));
const raw = JSON.parse(readFileSync(recordsFile, 'utf-8'));
const reports = Array.isArray(raw) ? raw : [raw];

const median = values => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

const declared = new Set();
const rows = stages.declarations.map(declaration => {
  const ids = declaration.chunks.map(chunk => String(chunk.id));
  ids.forEach(id => declared.add(id));
  let prefetched = 0;
  let failed = 0;
  let paired = 0;
  let late = 0;
  const leads = [];
  for (const report of reports) {
    for (const record of report.records ?? []) {
      if (!ids.includes(String(record.chunkId))) continue;
      if (record.prefetchStart === undefined) continue;
      // A failed or timed out prefetch put nothing in the cache. Records of
      // builds before the status field count as ok.
      if (record.prefetchStatus && record.prefetchStatus !== 'ok') {
        failed++;
        continue;
      }
      prefetched++;
      // `requested` is the application's own request; requests of the router
      // for <Link prefetch> are recorded apart in `linkRequested`.
      if (record.requested === undefined) continue;
      paired++;
      if (
        record.prefetchEnd === undefined ||
        record.prefetchEnd > record.requested
      ) {
        late++;
      }
      if (record.prefetchEnd !== undefined) {
        leads.push(record.requested - record.prefetchEnd);
      }
    }
  }
  return {
    declaration: `${declaration.file}:${declaration.line} ${declaration.request}`,
    stage: declaration.stage,
    kB:
      Math.round(declaration.chunks.reduce((s, c) => s + c.size, 0) / 102.4) /
      10,
    hitRate: prefetched
      ? `${Math.round((paired / prefetched) * 100)}%`
      : 'unknown',
    lateRate: paired ? `${Math.round((late / paired) * 100)}%` : 'unknown',
    failRate:
      prefetched + failed
        ? `${Math.round((failed / (prefetched + failed)) * 100)}%`
        : 'unknown',
    medianLeadMs: median(leads) ?? 'unknown',
  };
});
console.log('Declarations');
console.table(rows);

// Route JS is loaded by the router, not by an import() to declare.
const routeChunks = new Set((stages.routeChunks ?? []).map(String));
const undeclared = new Map();
for (const report of reports) {
  const interactive = report.stages?.interactive ?? Number.POSITIVE_INFINITY;
  for (const record of report.records ?? []) {
    const id = String(record.chunkId);
    if (
      declared.has(id) ||
      routeChunks.has(id) ||
      record.stage !== undefined ||
      record.requested === undefined
    )
      continue;
    if (record.requested < interactive) {
      undeclared.set(id, (undeclared.get(id) ?? 0) + 1);
    }
  }
}
console.log('Requested before interactive without a declaration');
console.table([...undeclared].map(([chunkId, times]) => ({ chunkId, times })));

console.log('Stage statistics');
console.table(
  stages.targets.flatMap(target =>
    Object.entries(target.stats).map(([stage, stats]) => ({
      target: `${target.kind}:${target.name}`,
      stage,
      kB: Math.round(stats.bytes / 102.4) / 10,
      requests: stats.requests,
      depth: stats.depth,
      estimatedMs: stats.time,
    })),
  ),
);
