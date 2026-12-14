import fs from 'node:fs';
import path from 'node:path';
import type { Manifest, moduleFederationPlugin } from '@module-federation/sdk';
import type { BridgeServiceCacheOptions } from '@module-federation/bridge-react/service-node';

export const EDGE_SERVICE_MANIFEST_SENTINEL =
  '__MODERN_MF_EDGE_MANIFEST_JSON__';
export const EDGE_SERVICE_ENTRY_NAME = 'mf-service-provider';

function normalizeExposesEntries(
  exposes: moduleFederationPlugin.Exposes | undefined,
): Array<[string, string[]]> {
  if (!exposes) return [];
  const entries: Array<[string, string[]]> = [];
  const add = (key: string, value: unknown) => {
    if (typeof value === 'string') {
      entries.push([key, [value]]);
      return;
    }
    if (Array.isArray(value)) {
      const requests = value.filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      );
      if (requests.length > 0) {
        entries.push([key, requests]);
      }
      return;
    }
    if (value && typeof value === 'object' && 'import' in value) {
      const imp = (value as { import: unknown }).import;
      if (typeof imp === 'string') {
        entries.push([key, [imp]]);
      } else if (Array.isArray(imp)) {
        const requests = imp.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        );
        if (requests.length > 0) {
          entries.push([key, requests]);
        }
      }
    }
  };
  if (Array.isArray(exposes)) {
    for (const item of exposes) {
      if (typeof item === 'string') add(item, item);
      else if (item && typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) add(k, v);
      }
    }
  } else {
    for (const [k, v] of Object.entries(exposes)) add(k, v);
  }
  return entries;
}

function resolveExposeSpecifier(appDirectory: string, request: string): string {
  const queryIndex = request.indexOf('?');
  const filePart = queryIndex >= 0 ? request.slice(0, queryIndex) : request;
  const queryPart = queryIndex >= 0 ? request.slice(queryIndex) : '';
  const resolved = path.isAbsolute(filePart)
    ? filePart
    : path.resolve(appDirectory, filePart);
  return `${resolved.replaceAll('\\', '/')}${queryPart}`;
}

function resolveEdgeServiceRuntimeModule(cliDirectory: string): string {
  const esmCandidate = path.resolve(
    cliDirectory,
    '../../esm/server/edgeService.mjs',
  );
  if (fs.existsSync(esmCandidate)) {
    return esmCandidate.replaceAll('\\', '/');
  }
  const tsCandidate = path.resolve(cliDirectory, '../server/edgeService.ts');
  if (fs.existsSync(tsCandidate)) {
    return tsCandidate.replaceAll('\\', '/');
  }
  return '@modern-js/plugin-module-federation/service';
}

export function writeEdgeServiceProviderEntry(options: {
  appDirectory: string;
  internalDirectory?: string;
  cliDirectory: string;
  exposes: moduleFederationPlugin.Exposes;
  basePaths: string[];
  manifestFileName?: string;
  cache?: BridgeServiceCacheOptions;
  cors?: boolean | string | string[];
}): string | undefined {
  const exposeEntries = normalizeExposesEntries(options.exposes);
  if (!exposeEntries.length) return undefined;

  const targetDir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  fs.mkdirSync(targetDir, { recursive: true });
  const entryPath = path.join(targetDir, 'mf-edge-service-provider.ts');

  const edgeServiceModule = resolveEdgeServiceRuntimeModule(
    options.cliDirectory,
  );
  const imports: string[] = [
    `import { createStaticBridgeServiceProvider } from ${JSON.stringify(edgeServiceModule)};`,
  ];
  const providerLines: string[] = [];

  exposeEntries.forEach(([exposeKey, requests]) => {
    const specifiers = requests.map(req =>
      resolveExposeSpecifier(options.appDirectory, req),
    );
    const targetSpecifier = specifiers[specifiers.length - 1];
    const preloadSpecifiers = specifiers.slice(0, -1);
    // Defer module evaluation until the first request inside fetch(), while
    // output.asyncChunks = false keeps the expose statically inlined in the Worker bundle.
    // For array exposes, evaluate preceding side-effect entries before importing the last target.
    if (preloadSpecifiers.length === 0) {
      providerLines.push(
        `  ${JSON.stringify(exposeKey)}: () => import(${JSON.stringify(targetSpecifier)}),`,
      );
    } else {
      const preloads = preloadSpecifiers
        .map(spec => `await import(${JSON.stringify(spec)});`)
        .join(' ');
      providerLines.push(
        `  ${JSON.stringify(exposeKey)}: async () => { ${preloads} return import(${JSON.stringify(targetSpecifier)}); },`,
      );
    }
  });

  const manifestFileName = options.manifestFileName || 'mf-manifest.json';

  const source = `${imports.join('\n')}

const manifest = JSON.parse(${JSON.stringify(EDGE_SERVICE_MANIFEST_SENTINEL)});
const manifestFileName = ${JSON.stringify(manifestFileName)};
const providers = {
${providerLines.join('\n')}
};
const basePaths = ${JSON.stringify(options.basePaths)};
const cache = ${options.cache ? JSON.stringify(options.cache) : 'undefined'};
const cors = ${options.cors !== undefined ? JSON.stringify(options.cors) : 'undefined'};

export const serviceProvider = createStaticBridgeServiceProvider({
  manifest,
  manifestFileName,
  providers,
  basePaths,
  cache,
  cors,
});

export const handleServiceRequest = serviceProvider.handle;
export const serviceMiddleware = serviceProvider.middleware;
export const serviceServerPlugin = serviceProvider.plugin;
export const fetch = serviceProvider.fetch;
export default serviceProvider;
`;

  const existing = fs.existsSync(entryPath)
    ? fs.readFileSync(entryPath, 'utf8')
    : undefined;
  if (existing !== source) {
    fs.writeFileSync(entryPath, source, 'utf8');
  }
  return entryPath;
}

function collectWorkerJsFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      collectWorkerJsFiles(fullPath, acc);
    } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) {
      acc.push(fullPath);
    }
  }
  return acc;
}

export function injectEdgeServiceManifest(
  workerDistOutputDir: string,
  entryName: string,
  manifest: Manifest,
  assetFiles?: string[],
): boolean {
  const seen = new Set<string>();
  const directCandidates: string[] = [];
  const pushCandidate = (file: string) => {
    const resolved = path.resolve(file);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      directCandidates.push(resolved);
    }
  };
  for (const asset of assetFiles || []) {
    if (/\.(?:js|mjs|cjs)$/.test(asset)) {
      pushCandidate(path.resolve(workerDistOutputDir, asset));
    }
  }
  pushCandidate(path.join(workerDistOutputDir, `${entryName}.js`));
  pushCandidate(path.join(workerDistOutputDir, `${entryName}.mjs`));
  pushCandidate(path.join(workerDistOutputDir, `${entryName}.cjs`));

  const serialized = JSON.stringify(JSON.stringify(manifest));
  const pattern = new RegExp(
    `(?:"${EDGE_SERVICE_MANIFEST_SENTINEL}"|'${EDGE_SERVICE_MANIFEST_SENTINEL}')`,
    'g',
  );
  const replaceInFiles = (files: string[]): boolean => {
    let updated = false;
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (!pattern.test(content)) continue;
      pattern.lastIndex = 0;
      const next = content.replace(pattern, () => serialized);
      if (next.includes(EDGE_SERVICE_MANIFEST_SENTINEL)) continue;
      fs.writeFileSync(file, next, 'utf8');
      updated = true;
    }
    return updated;
  };

  if (replaceInFiles(directCandidates)) {
    return true;
  }

  // Fallback for custom output.filename (e.g. contenthash or nested subdirectories).
  const scanned = collectWorkerJsFiles(workerDistOutputDir).filter(
    file => !seen.has(path.resolve(file)),
  );
  return replaceInFiles(scanned);
}
