import { readFile } from 'node:fs/promises';
import {
  chunkGraph,
  errors,
  moduleGraph,
  moduleName,
  packageGraph,
  parseReport,
  summary,
} from '../../shared/data';

// Only publish fields used by the demo. Full reports can contain source,
// absolute filesystem paths, environment details and compiler configuration.
export async function sampleData() {
  const data = parseReport(
    await readFile('.rsdoctor/rsdoctor-data.json', 'utf8'),
  );
  const graph = moduleGraph.parse(data.moduleGraph);
  for (const m of graph.modules) m.path = moduleName(m.path);
  return {
    moduleGraph: graph,
    chunkGraph: chunkGraph.parse(data.chunkGraph),
    packageGraph: packageGraph.parse(data.packageGraph),
    summary: summary.parse(data.summary),
    errors: errors
      .parse(data.errors)
      .map(({ level, code, title, description }) => ({
        level,
        code,
        title,
        description: description?.includes('size limit:')
          ? description
          : undefined,
      })),
  };
}
