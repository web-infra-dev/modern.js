import fs from 'node:fs';
import path from 'node:path';
import type { moduleFederationPlugin } from '@module-federation/sdk';
import { MODERN_MF_ROOT_QUERY } from './rootExposes';

const MODULE_EXTENSIONS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs'];

interface ScopeRouteNode {
  id?: string;
  path?: string;
  index?: boolean;
  clientData?: string;
  children?: ScopeRouteNode[];
  _scopeAncestors?: Array<{ id: string; path: string }>;
}

interface RouteScopeGraph {
  routes?: ScopeRouteNode[];
  entryName?: string;
  srcDirectory?: string;
  internalSrcAlias?: string;
  ssrMode?: boolean;
  enableRsc?: boolean;
}

interface PrunedLoaderNode {
  path?: string;
  index?: boolean;
  loaderVar?: string;
  children?: PrunedLoaderNode[];
}

function extractExposeImport(
  value: moduleFederationPlugin.ExposesObject[string],
): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  if (value && typeof value === 'object' && 'import' in value) {
    return Array.isArray(value.import) ? value.import[0] : value.import;
  }
  return undefined;
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .replace(/^\.\//, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'root'
  );
}

function joinRoutePath(base: string, part: string): string {
  return (
    (part.startsWith('/') ? part : `${base}/${part}`)
      .replace(/\/+/g, '/')
      .replace(/\/$/, '') || '/'
  );
}

function normalizeScopePath(value: string): string {
  return value.replace(/\/+$/, '') || '/';
}

/**
 * Mirrors `@modern-js/runtime/src/cli/federation/select.ts` so `createRoot({ route })`
 * exposes only prefetch the selected subtree (preserving ancestor layout loaders
 * without consuming URL segments).
 */
function selectRouteScope(
  routes: ScopeRouteNode[],
  rawRoute: string,
): ScopeRouteNode[] {
  const selectedPath = normalizeScopePath(rawRoute);
  if (selectedPath === '/') return routes;

  const candidates: Array<{
    node: ScopeRouteNode;
    ancestors: ScopeRouteNode[];
    key: object | string;
  }> = [];

  const visit = (
    nodes: ScopeRouteNode[],
    base: string,
    ancestors: ScopeRouteNode[],
  ) => {
    for (const node of nodes) {
      const nodePath = node.path || '';
      const normalized = joinRoutePath(base, nodePath);
      const origin = node._scopeAncestors?.find(
        item =>
          item.path &&
          joinRoutePath(base, item.path) === selectedPath &&
          (normalized === selectedPath ||
            normalized.startsWith(`${selectedPath}/`)),
      );
      if (origin) {
        candidates.push({
          node,
          ancestors,
          key: `${ancestors.map(p => p.id).join('/')}\0${origin.id}`,
        });
      } else if (nodePath && normalized === selectedPath) {
        candidates.push({ node, ancestors, key: node });
      }
      if (node.children?.length) {
        visit(node.children, normalized, [...ancestors, node]);
      }
    }
  };
  visit(routes, '', []);

  const roots = candidates.filter(
    candidate =>
      !candidates.some(other => candidate.ancestors.includes(other.node)),
  );
  if (!roots.length) return [];

  const targets = new Set(roots.map(r => r.node));
  const allowed = new Set(roots.flatMap(r => [...r.ancestors, r.node]));

  const copy = (
    nodes: ScopeRouteNode[],
    base = '',
    inside = false,
  ): ScopeRouteNode[] =>
    nodes.flatMap(node => {
      if (!inside && !allowed.has(node)) return [];
      const selected = inside || targets.has(node);
      const result: ScopeRouteNode = { ...node };
      const originalPath = joinRoutePath(base, node.path || '');
      if (!selected) {
        delete result.path;
      } else if (targets.has(node) || node.path?.startsWith('/')) {
        if (originalPath === selectedPath) {
          result.path = '/';
        } else if (originalPath.startsWith(`${selectedPath}/`)) {
          result.path = originalPath.slice(selectedPath.length);
        }
      }
      if (result.children?.length) {
        result.children = copy(result.children, originalPath, selected);
      }
      return [result];
    });

  return copy(routes);
}

function parseRootExportHints(
  filePath: string,
  metaName: string,
): { entryName?: string; rootRoute?: string } {
  let source = '';
  try {
    source = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  const escapedMeta = metaName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const entryMatch = new RegExp(
    `@${escapedMeta}/runtime/registry/([^'"\\s]+)['"]`,
  ).exec(source);
  const routeMatch =
    /\bcreateRoot\s*\(\s*\{[^}]*\broute\s*:\s*['"]([^'"]+)['"]/.exec(source);
  return {
    entryName: entryMatch?.[1],
    rootRoute: routeMatch?.[1],
  };
}

function findRouteScopeFile(options: {
  internalDir: string;
  hintEntryName?: string;
  entrypoints?: Array<{ entryName: string; isMainEntry?: boolean }>;
}): string | undefined {
  const { internalDir, hintEntryName, entrypoints } = options;
  const candidates: string[] = [];
  if (hintEntryName) {
    candidates.push(path.join(internalDir, hintEntryName, 'route-scope.json'));
  }
  const mainEntry = entrypoints?.find(e => e.isMainEntry)?.entryName;
  if (mainEntry) {
    candidates.push(path.join(internalDir, mainEntry, 'route-scope.json'));
  }
  candidates.push(
    path.join(internalDir, 'index', 'route-scope.json'),
    path.join(internalDir, 'main', 'route-scope.json'),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    for (const dirent of fs.readdirSync(internalDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const candidate = path.join(internalDir, dirent.name, 'route-scope.json');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // internalDir may not exist yet
  }
  return undefined;
}

function resolveClientDataImport(
  rawSpec: string,
  srcDirectory?: string,
  internalSrcAlias?: string,
): { importPath: string; hasNamedLoader: boolean } | undefined {
  let diskBase = rawSpec;
  if (internalSrcAlias && srcDirectory) {
    if (rawSpec === internalSrcAlias) {
      diskBase = srcDirectory;
    } else if (rawSpec.startsWith(`${internalSrcAlias}/`)) {
      diskBase = path.join(
        srcDirectory,
        rawSpec.slice(internalSrcAlias.length + 1),
      );
    }
  }
  const resolvedDisk = MODULE_EXTENSIONS.map(ext => `${diskBase}${ext}`).find(
    candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  );
  const importPath = (resolvedDisk || rawSpec).replace(/\\/g, '/');
  let hasNamedLoader = true;
  if (resolvedDisk) {
    try {
      const src = fs.readFileSync(resolvedDisk, 'utf8');
      hasNamedLoader =
        /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+loader\b/.test(
          src,
        ) || /\bexport\s*\{[^}]*\bloader\b[^}]*\}/.test(src);
    } catch {
      hasNamedLoader = true;
    }
  }
  return { importPath, hasNamedLoader };
}

function serializeTree(node: PrunedLoaderNode): string {
  const parts: string[] = [];
  if (node.path !== undefined) parts.push(`p:${JSON.stringify(node.path)}`);
  if (node.index) parts.push('i:1');
  if (node.loaderVar) parts.push(`l:${node.loaderVar}`);
  if (node.children?.length) {
    parts.push(`c:[${node.children.map(serializeTree).join(',')}]`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * For `?modern-mf-root` application exposes (e.g. `./App`), reuses Modern.js's
 * generated `route-scope.json` route tree (preserving `__pathless` layouts,
 * `[param]` segments, dot-separated routes, and `createRoot({ route })` scopes)
 * and emits a sibling `<Expose>.data.client` aggregator module (lazy by default;
 * users opt into eager inlining by declaring `eager: true` explicitly in `exposes`).
 */
export function attachModernRouteDataAggregators(options: {
  appDirectory: string;
  internalDirectory?: string;
  metaName: string;
  entrypoints?: Array<{ entryName: string; isMainEntry?: boolean }>;
  exposes?: moduleFederationPlugin.ModuleFederationPluginOptions['exposes'];
  explicitExposeKeys?: ReadonlySet<string>;
}): void {
  const {
    appDirectory,
    internalDirectory,
    metaName,
    entrypoints,
    exposes,
    explicitExposeKeys,
  } = options;
  if (!exposes || typeof exposes !== 'object' || Array.isArray(exposes)) {
    return;
  }

  const rootExposes: Array<{ exposeKey: string; cleanFilePath: string }> = [];
  for (const [key, value] of Object.entries(exposes)) {
    const imp = extractExposeImport(value);
    if (!imp || !imp.includes(MODERN_MF_ROOT_QUERY)) continue;
    rootExposes.push({
      exposeKey: key,
      cleanFilePath: path.resolve(appDirectory, imp.split('?')[0]),
    });
  }
  if (!rootExposes.length) return;

  const internalDir =
    internalDirectory || path.join(appDirectory, 'node_modules', '.modern-js');
  const runtimeDataLoaderSpec = `@${metaName}/runtime/data-loader`;
  const outDir = path.join(internalDir, 'mf-route-data');

  for (const { exposeKey, cleanFilePath } of rootExposes) {
    const hints = parseRootExportHints(cleanFilePath, metaName);
    const scopeFile = findRouteScopeFile({
      internalDir,
      hintEntryName: hints.entryName,
      entrypoints,
    });
    if (!scopeFile) continue;

    let graph: RouteScopeGraph;
    try {
      graph = JSON.parse(fs.readFileSync(scopeFile, 'utf8')) as RouteScopeGraph;
    } catch {
      continue;
    }
    if (
      graph.enableRsc ||
      !Array.isArray(graph.routes) ||
      !graph.routes.length
    ) {
      continue;
    }

    const scopedRoutes = hints.rootRoute
      ? selectRouteScope(graph.routes, hints.rootRoute)
      : graph.routes;

    const loaderImports: string[] = [];
    let loaderCounter = 0;
    const importVarByPath = new Map<string, string>();

    const registerLoader = (rawSpec: string): string | undefined => {
      const resolved = resolveClientDataImport(
        rawSpec,
        graph.srcDirectory,
        graph.internalSrcAlias,
      );
      if (!resolved) return undefined;
      const existing = importVarByPath.get(resolved.importPath);
      if (existing) return existing;
      const varName = `__rl_${loaderCounter++}`;
      importVarByPath.set(resolved.importPath, varName);
      if (resolved.hasNamedLoader) {
        loaderImports.push(
          `import { loader as ${varName} } from ${JSON.stringify(resolved.importPath)};`,
        );
      } else {
        loaderImports.push(
          `import ${varName} from ${JSON.stringify(resolved.importPath)};`,
        );
      }
      return varName;
    };

    const buildSkeleton = (nodes: ScopeRouteNode[]): PrunedLoaderNode[] =>
      nodes.map(node => {
        const loaderVar = node.clientData
          ? registerLoader(node.clientData)
          : undefined;
        const children = node.children?.length
          ? buildSkeleton(node.children)
          : [];
        return {
          ...(node.path !== undefined ? { path: node.path } : {}),
          ...(node.index ? { index: true } : {}),
          ...(loaderVar ? { loaderVar } : {}),
          ...(children.length ? { children } : {}),
        };
      });

    const routeTree = buildSkeleton(scopedRoutes);
    if (!routeTree.length || !loaderImports.length) continue;

    const dataExposeKey =
      exposeKey === '.' ? './data.client' : `${exposeKey}.data.client`;

    // Respect explicit user-configured `<Expose>.data.client` entries (e.g. manual `eager: true`).
    const isExplicit = explicitExposeKeys
      ? explicitExposeKeys.has(dataExposeKey)
      : Object.prototype.hasOwnProperty.call(exposes, dataExposeKey);
    if (isExplicit) continue;

    // Check if the user also wrote a manual sibling `<Expose>.data.client.ts`
    const baseWithoutExt = cleanFilePath.replace(
      path.extname(cleanFilePath),
      '',
    );
    const manualSibling = [
      `${baseWithoutExt}.data.client.ts`,
      `${baseWithoutExt}.data.client.tsx`,
      `${baseWithoutExt}.data.client.js`,
    ].find(candidate => fs.existsSync(candidate));

    const lines: string[] = [
      `import { prefetchRouteLoader } from ${JSON.stringify(runtimeDataLoaderSpec)};`,
    ];
    if (manualSibling) {
      lines.push(
        `import * as __manualDataMod from ${JSON.stringify(manualSibling.replace(/\\/g, '/'))};`,
      );
    }
    lines.push(...loaderImports);

    lines.push(`
const __TREE = [${routeTree.map(serializeTree).join(',')}];

function __normBase(raw) {
  if (!raw || raw === '/') return '/';
  const clean = '/' + String(raw).replace(/^\\/+|\\/+$/g, '');
  return clean === '/' ? '/' : clean;
}

function __splitSegs(raw) {
  const clean = String(raw || '/').trim();
  if (!clean || clean === '/') return [];
  return clean.replace(/^\\/+|\\/+$/g, '').split('/').filter(Boolean);
}

function __matchSegs(patSegs, pathSegs, offset) {
  const params = {};
  let score = 0;
  let idx = offset;
  for (let i = 0; i < patSegs.length; i++) {
    const p = patSegs[i];
    if (p === '*') {
      params['*'] = pathSegs.slice(idx).join('/');
      score += 1;
      idx = pathSegs.length;
      break;
    }
    const isOpt = p.startsWith(':') && p.endsWith('?');
    if (idx >= pathSegs.length) {
      if (isOpt) continue;
      return undefined;
    }
    const actual = pathSegs[idx];
    if (p.startsWith(':')) {
      const name = isOpt ? p.slice(1, -1) : p.slice(1);
      params[name] = decodeURIComponent(actual);
      score += 2;
      idx += 1;
    } else if (p === actual) {
      score += 3;
      idx += 1;
    } else {
      return undefined;
    }
  }
  return { nextOffset: idx, params, score };
}

function __matchBranch(nodes, pathSegs, offset) {
  let best = undefined;
  for (const node of nodes) {
    const patSegs = __splitSegs(node.p);
    const step = __matchSegs(patSegs, pathSegs, offset);
    if (!step) continue;

    if (node.c && node.c.length) {
      const child = __matchBranch(node.c, pathSegs, step.nextOffset);
      if (child) {
        const total = step.score + child.score;
        if (!best || total > best.score) {
          best = {
            score: total,
            params: { ...step.params, ...child.params },
            loaders: node.l ? [node.l, ...child.loaders] : child.loaders,
          };
        }
      }
    }

    if (step.nextOffset === pathSegs.length) {
      if (node.i || !node.c || !node.c.length || node.l) {
        const total = step.score + (node.i ? 1 : 0);
        if (!best || total > best.score) {
          best = {
            score: total,
            params: step.params,
            loaders: node.l ? [node.l] : [],
          };
        }
      }
    }
  }
  return best;
}

export async function fetchData(params, ctx) {
  const tasks = [];
  ${
    manualSibling
      ? `const __manualFetch = Object(__manualDataMod)['fetchData'];
  if (typeof __manualFetch === 'function') {
    tasks.push(Promise.resolve(__manualFetch(params, ctx)));
  }`
      : ''
  }
  const rawUrl = (ctx && ctx.url) || (typeof window !== 'undefined' ? window.location.href : '/');
  let pathname = '/';
  try {
    pathname = new URL(rawUrl, typeof window !== 'undefined' && window.location ? window.location.origin : 'http://localhost').pathname || '/';
  } catch {}

  const base = __normBase(ctx && ctx.basename);
  let relPath = pathname;
  if (base !== '/') {
    if (pathname === base) {
      relPath = '/';
    } else if (pathname.startsWith(base + '/')) {
      relPath = pathname.slice(base.length);
    } else {
      if (tasks.length > 0) await Promise.allSettled(tasks);
      return;
    }
  }

  const matched = __matchBranch(__TREE, __splitSegs(relPath), 0);
  if (matched && matched.loaders.length) {
    for (const loader of matched.loaders) {
      if (typeof loader !== 'function') continue;
      tasks.push(
        prefetchRouteLoader(loader, { params: matched.params }, { url: rawUrl }),
      );
    }
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}
`);

    fs.mkdirSync(outDir, { recursive: true });
    const aggFile = path.join(
      outDir,
      `${sanitizeSlug(exposeKey)}.data.client.js`,
    );
    const content = `${lines.join('\n')}\n`;
    if (
      !fs.existsSync(aggFile) ||
      fs.readFileSync(aggFile, 'utf8') !== content
    ) {
      fs.writeFileSync(aggFile, content, 'utf8');
    }

    // Keep generated aggregator lazy by default so route loaders stay split out of
    // `remoteEntry.js` and may import shared packages without tripping ExposeEagerPlugin.
    exposes[dataExposeKey] = aggFile;
  }
}
