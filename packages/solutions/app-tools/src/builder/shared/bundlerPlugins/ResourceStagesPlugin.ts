import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { gzipSync } from 'zlib';
import { NESTED_ROUTE_SPEC_FILE, ROUTE_MANIFEST_FILE } from '@modern-js/utils';
import {
  RESOURCE_STAGES,
  type ResourcePreloadPlan,
  selectMatchedResourcePreloads,
} from '@modern-js/utils/universal';
import type { Rspack } from '@rsbuild/core';
import {
  ELEMENT_STAGES,
  type NormalizedResourceStages,
  type StagedRenderingUserConfig,
  matchesPatternList,
  normalizeResourceStages,
} from '../resourceStages/config';
import { getElementDeclarationKey } from '../resourceStages/elementKey';
import {
  type StageComponentDeclaration,
  parseStageDeclarations,
} from '../resourceStages/parse';
import {
  type ChunkId,
  type ChunkInfo,
  type DeclarationInfo,
  type EntryInfo,
  type Plan,
  type PreloadItem,
  type RouteInfo,
  type Snapshot,
  type TargetPlan,
  checkBudgets,
  formatBytes,
  planResourceStages,
} from '../resourceStages/plan';
import {
  STAGE_CHUNK_PREFIX,
  type StageMacroDiagnostic,
  inspectNeverComponentSource,
} from '../resourceStages/stageMacro';

const PLUGIN_NAME = 'ModernjsResourceStagesPlugin';
const PLACEHOLDER = '<!--modern-resource-stages-->';
export const RESOURCE_STAGES_REPORT_FILE = 'staged-rendering.json';

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

type Compiler = Rspack.Compiler;
type Compilation = Rspack.Compilation;
type ChunkGroup = Compilation['chunkGroups'][number];
type Module = Compilation['modules'] extends ReadonlySet<infer M> ? M : never;

export interface ResourceStagesPluginOptions {
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin;
  /** `performance.stagedRendering`; `true` is passed as `{}`. */
  config: StagedRenderingUserConfig;
  appDirectory: string;
  internalDirectory?: string;
  srcDirectory?: string;
  isServerRendered: (entryName: string) => boolean;
  isStreaming?: (entryName: string) => boolean;
  bundleId?: string;
  distDirectory?: string;
  staticJsDir?: string;
  disableFilenameHash?: boolean;
  nonce?: string;
  crossOriginLoading?: false | 'anonymous' | 'use-credentials';
}

export interface StaticLeakRecord {
  scope: string;
  module: string;
  declaredAt: string;
  leakedIntoChunk: string;
  shortestStaticChain: string[];
}

export interface OtherRouteStaticUsage {
  module: string;
  declaredDeferredIn: string;
  staticallyUsedIn: string[];
}

export interface CssTierAudit {
  criticalCss: { files: string[]; gzipBytes: number };
  ssrAsyncCss: {
    visible: { files: string[]; gzipBytes: number };
    viewport: { files: string[]; gzipBytes: number };
  };
  clientOnlyAsyncCss: { files: string[]; gzipBytes: number };
}

interface NestedRoute {
  id?: string;
  children?: NestedRoute[];
}

const normalizePublicPath = (publicPath?: string) => {
  if (!publicPath || publicPath === 'auto') {
    return '';
  }
  return publicPath.endsWith('/') ? publicPath : `${publicPath}/`;
};

const contentHash = (content: string) =>
  createHash('md5').update(content).digest('hex').slice(0, 8);

const serialize = (value: unknown) =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

const payloadScript = (payload: unknown) =>
  `(self.${RESOURCE_STAGES}=self.${RESOURCE_STAGES}||[]).push(${serialize(payload)})`;

const getResourcePath = (module: Module | null | undefined) => {
  if (!module) {
    return undefined;
  }
  const resource =
    (module as { resource?: string }).resource ??
    (
      module as { nameForCondition?: () => string | undefined }
    ).nameForCondition?.();
  return resource?.replace(/\?.*$/, '');
};

const getHtmlEntries = (options: unknown): string[] => {
  if (!options || typeof options !== 'object') {
    return [];
  }
  const symbol = Object.getOwnPropertySymbols(options).find(
    item => item.description === 'entryName',
  );
  const entryName = symbol
    ? (options as Record<symbol, unknown>)[symbol]
    : undefined;
  if (typeof entryName === 'string') {
    return [entryName];
  }
  const { chunks } = options as { chunks?: unknown };
  return Array.isArray(chunks) ? (chunks as string[]) : [];
};

const escapeAttribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

export const renderPreloadTag = (
  item: PreloadItem,
  crossOriginLoading?: false | 'anonymous' | 'use-credentials',
  nonce?: string,
) => {
  let crossorigin: string | undefined;
  if (item.i) {
    crossorigin = crossOriginLoading || 'anonymous';
  } else if (
    crossOriginLoading &&
    (crossOriginLoading === 'use-credentials' ||
      /^([a-z][a-z\d+\-.]*:)?\/\//i.test(item.h))
  ) {
    crossorigin = crossOriginLoading;
  }
  return `<link rel="preload" as="${item.a}" href="${escapeAttribute(item.h)}"${
    crossorigin ? ` crossorigin="${crossorigin}"` : ''
  }${item.i ? ` integrity="${escapeAttribute(item.i)}"` : ''}${
    nonce ? ` nonce="${escapeAttribute(nonce)}"` : ''
  }${item.l ? ' fetchpriority="low"' : ''}>`;
};

const DYNAMIC_IMPORT_DEP_TYPES = /import\(\)|context element|lazy/i;

/**
 * Pure route-scoped static dependency leak analyzer.
 * Exposed for direct unit testing as well as Rspack compilation execution.
 */
export function analyzeRouteScopedLeaks(input: {
  /** Scope name (`route:<id>` or `entry:<name>`) -> chunk ids loaded up front for that scope. */
  scopeInitialChunks: Map<string, Set<ChunkId>>;
  /** Chunk id -> normalized module paths contained in that chunk (after unwrapping ConcatenatedModule). */
  chunkModules: Map<ChunkId, Set<string>>;
  /** Module path -> incoming static edges (origin module path). Dynamic `import()` edges must be excluded. */
  staticIncoming: Map<string, Set<string>>;
  /** Deferred component declarations to audit. */
  deferred: Array<{
    scope: string;
    targetModule: string;
    declaredAt: string;
  }>;
  allowlist?: (string | RegExp)[];
  baselineKeys?: Set<string>;
}): {
  leaks: StaticLeakRecord[];
  otherRouteStaticUsages: OtherRouteStaticUsage[];
} {
  const {
    scopeInitialChunks,
    chunkModules,
    staticIncoming,
    deferred,
    allowlist = [],
    baselineKeys = new Set<string>(),
  } = input;

  const findShortestStaticChain = (
    targetModule: string,
    scopeChunkIds: Set<ChunkId>,
  ): string[] => {
    const scopeModSet = new Set<string>();
    for (const cid of scopeChunkIds) {
      for (const m of chunkModules.get(cid) ?? []) {
        scopeModSet.add(m);
      }
    }
    const visited = new Set<string>([targetModule]);
    const queue: string[][] = [[targetModule]];
    let bestChain: string[] = [targetModule];
    while (queue.length) {
      const chain = queue.shift()!;
      const cur = chain[0];
      const parents = [...(staticIncoming.get(cur) ?? [])].filter(
        p => p !== cur && !visited.has(p) && scopeModSet.has(p),
      );
      if (!parents.length) {
        if (chain.length > 1) {
          return chain;
        }
        continue;
      }
      for (const parent of parents) {
        visited.add(parent);
        const next = [parent, ...chain];
        bestChain = next;
        const grandParents = [...(staticIncoming.get(parent) ?? [])].filter(
          gp => gp !== parent && scopeModSet.has(gp),
        );
        if (!grandParents.length) {
          return next;
        }
        queue.push(next);
      }
    }
    return bestChain;
  };

  const leaks: StaticLeakRecord[] = [];
  const otherRouteStaticUsages: OtherRouteStaticUsage[] = [];

  for (const item of deferred) {
    if (matchesPatternList(item.targetModule, allowlist)) {
      continue;
    }
    const ownChunks = scopeInitialChunks.get(item.scope);
    let leakedInOwnScope = false;

    if (ownChunks) {
      for (const cid of ownChunks) {
        if (chunkModules.get(cid)?.has(item.targetModule)) {
          leakedInOwnScope = true;
          const baselineKey = `${item.scope}\0${item.targetModule}`;
          if (!baselineKeys.has(baselineKey)) {
            leaks.push({
              scope: item.scope,
              module: item.targetModule,
              declaredAt: item.declaredAt,
              leakedIntoChunk: String(cid),
              shortestStaticChain: findShortestStaticChain(
                item.targetModule,
                ownChunks,
              ),
            });
          }
          break;
        }
      }
    }

    // Track other routes/entries that legitimately statically use this module
    // without falsely flagging them as leaks for this route.
    if (!leakedInOwnScope) {
      const otherScopes: string[] = [];
      for (const [otherScope, otherChunks] of scopeInitialChunks) {
        if (otherScope === item.scope) continue;
        for (const cid of otherChunks) {
          if (chunkModules.get(cid)?.has(item.targetModule)) {
            otherScopes.push(otherScope);
            break;
          }
        }
      }
      if (otherScopes.length) {
        otherRouteStaticUsages.push({
          module: item.targetModule,
          declaredDeferredIn: `${item.scope} (${item.declaredAt})`,
          staticallyUsedIn: otherScopes,
        });
      }
    }
  }

  return { leaks, otherRouteStaticUsages };
}

/**
 * Pure 3-tier CSS classifier for `selectiveCss`.
 * Classifies chunks into `criticalCss`, `ssrAsyncCss` (`visible` / `viewport`),
 * and `clientOnlyAsyncCss` (`stage_csr_*`), with gzip byte totals.
 */
export function classifySelectiveCss(snapshot: Snapshot): {
  audit: CssTierAudit;
  clientOnlyGlobal: string[];
  routes: Record<
    string,
    {
      critical: string[];
      ssrVisible: string[];
      ssrViewport: string[];
      clientOnly: string[];
    }
  >;
} {
  const initialCss = new Set<string>();
  const visibleCss = new Set<string>();
  const viewportCss = new Set<string>();
  const clientOnlyCss = new Set<string>();
  const fileSizeMap = new Map<string, number>();

  const recordSizes = (chunk: ChunkInfo) => {
    for (const cssUrl of chunk.css) {
      if (!fileSizeMap.has(cssUrl)) {
        fileSizeMap.set(cssUrl, chunk.fileSizes?.[cssUrl] ?? 0);
      }
    }
  };

  const allInitialIds = new Set<ChunkId>();
  for (const entry of snapshot.entries.values()) {
    for (const id of entry.initial) {
      allInitialIds.add(id);
    }
  }

  const chunkTier = new Map<
    ChunkId,
    'critical' | 'ssrVisible' | 'ssrViewport' | 'clientOnly'
  >();

  for (const [id, chunk] of snapshot.chunks) {
    recordSizes(chunk);
    const name = chunk.name ?? String(id);
    if (allInitialIds.has(id)) {
      chunkTier.set(id, 'critical');
      for (const cssUrl of chunk.css) initialCss.add(cssUrl);
    } else if (name.startsWith(STAGE_CHUNK_PREFIX.clientOnly)) {
      chunkTier.set(id, 'clientOnly');
      for (const cssUrl of chunk.css) clientOnlyCss.add(cssUrl);
    } else if (name.startsWith(STAGE_CHUNK_PREFIX.viewport)) {
      chunkTier.set(id, 'ssrViewport');
      for (const cssUrl of chunk.css) viewportCss.add(cssUrl);
    } else if (
      name.startsWith(STAGE_CHUNK_PREFIX.ssr) ||
      name.startsWith(STAGE_CHUNK_PREFIX.never)
    ) {
      chunkTier.set(id, 'ssrVisible');
      for (const cssUrl of chunk.css) visibleCss.add(cssUrl);
    }
  }

  // Shared CSS referenced by critical/visible/viewport SSR chunks must never be dropped as clientOnly.
  for (const cssUrl of [...initialCss, ...visibleCss, ...viewportCss]) {
    clientOnlyCss.delete(cssUrl);
  }
  for (const cssUrl of initialCss) {
    visibleCss.delete(cssUrl);
    viewportCss.delete(cssUrl);
  }
  for (const cssUrl of visibleCss) {
    viewportCss.delete(cssUrl);
  }

  const routes: Record<
    string,
    {
      critical: string[];
      ssrVisible: string[];
      ssrViewport: string[];
      clientOnly: string[];
    }
  > = {};

  for (const [routeName, route] of snapshot.routes) {
    const rCritical = new Set<string>();
    const rVisible = new Set<string>();
    const rViewport = new Set<string>();
    const rClientOnly = new Set<string>();

    for (const id of route.chunks) {
      const chunk = snapshot.chunks.get(id);
      if (!chunk) continue;
      for (const cssUrl of chunk.css) {
        rCritical.add(cssUrl);
        initialCss.add(cssUrl);
        clientOnlyCss.delete(cssUrl);
      }
    }

    for (const id of route.reachable) {
      const chunk = snapshot.chunks.get(id);
      if (!chunk || !chunk.css.length) continue;
      const tier = chunkTier.get(id);
      for (const cssUrl of chunk.css) {
        if (rCritical.has(cssUrl)) continue;
        if (tier === 'clientOnly' && !visibleCss.has(cssUrl)) {
          rClientOnly.add(cssUrl);
        } else if (tier === 'ssrViewport' && !visibleCss.has(cssUrl)) {
          rViewport.add(cssUrl);
        } else if (tier === 'ssrVisible') {
          rVisible.add(cssUrl);
        }
      }
    }

    routes[routeName] = {
      critical: [...rCritical],
      ssrVisible: [...rVisible],
      ssrViewport: [...rViewport],
      clientOnly: [...rClientOnly],
    };
  }

  const sumBytes = (files: Set<string>) =>
    [...files].reduce((total, f) => total + (fileSizeMap.get(f) ?? 0), 0);

  return {
    audit: {
      criticalCss: {
        files: [...initialCss],
        gzipBytes: sumBytes(initialCss),
      },
      ssrAsyncCss: {
        visible: {
          files: [...visibleCss],
          gzipBytes: sumBytes(visibleCss),
        },
        viewport: {
          files: [...viewportCss],
          gzipBytes: sumBytes(viewportCss),
        },
      },
      clientOnlyAsyncCss: {
        files: [...clientOnlyCss],
        gzipBytes: sumBytes(clientOnlyCss),
      },
    },
    clientOnlyGlobal: [...clientOnlyCss],
    routes,
  };
}

/**
 * Build half of `performance.stagedRendering`: consumes SWC macro metadata and
 * Rspack's ChunkGraph / ModuleGraph to compute staged preloads, route-scoped
 * static leak diagnostics, built-in zero-FOUC selective CSS manifests, direct
 * boundary checks, budget audits, and `staged-rendering.json`.
 */
export class ResourceStagesPlugin {
  readonly name = 'ResourceStagesPlugin';

  private options: ResourceStagesPluginOptions;

  private stages: NormalizedResourceStages;

  private parseCache = new Map<
    string,
    { mtime: number; result: ReturnType<typeof parseStageDeclarations> }
  >();

  private sizeCache = new Map<string, number>();

  constructor(options: ResourceStagesPluginOptions) {
    this.options = options;
    this.stages = normalizeResourceStages(options.config);
    this.writeStageTypes();
  }

  private writeStageTypes() {
    const { srcDirectory } = this.options;
    if (!srcDirectory) {
      return;
    }
    const custom = this.stages.order.filter(
      stage => !['visible', 'interactive', 'idle'].includes(stage),
    );
    const file = path.join(srcDirectory, 'modern-resource-stages.d.ts');
    const header =
      '// Generated from performance.stagedRendering.stages, do not edit.';
    const legacyHeader =
      '// Generated from performance.resourceStages.stages, do not edit.';
    try {
      const existing = fs.existsSync(file)
        ? fs.readFileSync(file, 'utf-8')
        : undefined;
      if (!custom.length) {
        if (
          existing?.startsWith(header) ||
          existing?.startsWith(legacyHeader)
        ) {
          fs.unlinkSync(file);
        }
        return;
      }
      const content = `${header}
declare global {
  interface ModernResourceStages {
${custom
  .map(
    stage =>
      `    ${/^[A-Za-z_$][\w$]*$/.test(stage) ? stage : JSON.stringify(stage)}: true;`,
  )
  .join('\n')}
  }
}

export {};
`;
      if (existing !== content) {
        fs.writeFileSync(file, content);
      }
    } catch {
      // Types are a convenience; a read-only source tree must not fail the build.
    }
  }

  apply(compiler: Compiler) {
    const { target } = compiler.options;
    const targets = Array.isArray(target) ? target : [target];
    if (targets.some(t => typeof t === 'string' && /node|webworker/.test(t))) {
      return;
    }
    const { Compilation, sources, WebpackError } = compiler.rspack;

    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, compilation => {
      const htmlNames = new Map<string, string[]>();
      this.options.HtmlBundlerPlugin.getCompilationHooks(
        compilation,
      ).beforeEmit.tapAsync(PLUGIN_NAME, (data, callback) => {
        if (data.html.includes('</head>')) {
          htmlNames.set(data.outputName, getHtmlEntries(data.plugin.options));
          data.html = data.html.replace('</head>', `${PLACEHOLDER}</head>`);
        }
        callback(null, data);
      });

      compilation.hooks.processAssets.tapPromise(
        {
          name: PLUGIN_NAME,
          stage: Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
        },
        async () => {
          const report = (
            message: string,
            level: 'warn' | 'error' = 'warn',
          ) => {
            const err = new WebpackError(`[resource stages] ${message}`);
            if (level === 'error') {
              compilation.errors.push(err);
            } else {
              compilation.warnings.push(err);
            }
          };
          const htmlParts = new Map<string, string>();
          try {
            const result = this.run(compilation, report);
            for (const [entry, html] of result.html) {
              htmlParts.set(entry, html);
            }
            this.emitFiles(compilation, result, sources.RawSource);
          } finally {
            for (const [htmlName, entries] of htmlNames) {
              const asset = compilation.getAsset(htmlName);
              if (!asset) {
                continue;
              }
              const html = asset.source.source().toString();
              if (!html.includes(PLACEHOLDER)) {
                continue;
              }
              compilation.updateAsset(
                htmlName,
                new sources.RawSource(
                  html.replace(PLACEHOLDER, () =>
                    entries.map(entry => htmlParts.get(entry) ?? '').join(''),
                  ),
                ),
              );
            }
          }
        },
      );
    });
  }

  private run(
    compilation: Compilation,
    report: (message: string, level?: 'warn' | 'error') => void,
  ) {
    const { publicPath } = compilation
      .getStats()
      .toJson({ all: false, publicPath: true });
    const prefix = normalizePublicPath(publicPath);
    const noPreload = publicPath === 'auto';
    if (noPreload) {
      report(
        'output.assetPrefix is "auto", so "critical" chunks are prefetched after first paint instead of preloaded from the HTML.',
      );
    }
    const routeManifest = this.readRouteManifest(compilation);
    const { snapshot, declaringChunksByFile } = this.collect(
      compilation,
      prefix,
      routeManifest,
      report,
    );
    const routes = this.options.config.streamingRoutePreload;
    const routeRule =
      routes === true || (typeof routes === 'object' && routes !== null);
    const plan = planResourceStages(snapshot, this.stages, {
      routeRule,
      noPreload,
    });
    for (const warning of plan.warnings) {
      report(warning, 'warn');
    }
    for (const error of plan.errors) {
      report(error, 'error');
    }

    const duplicates = this.findDuplicateModules(compilation, snapshot, plan);
    for (const target of plan.targets) {
      const entry = snapshot.entries.get(target.entry);
      const initialChunks = [...(entry?.initial ?? [])].map(id =>
        snapshot.chunks.get(id),
      );
      const entryBytes = initialChunks.reduce<number>(
        (sum, chunk) => sum + (chunk?.size ?? 0),
        0,
      );
      const entryRequests = initialChunks.reduce<number>(
        (sum, chunk) => sum + (chunk ? chunk.js.length + chunk.css.length : 0),
        0,
      );
      for (const warning of checkBudgets(
        target,
        this.stages,
        entryBytes,
        entryRequests,
      )) {
        report(warning);
      }
      for (const [stage, count] of duplicates.get(target) ?? []) {
        report(
          `${target.kind} "${target.name}": ${count} modules of stage "${stage}" are also bundled into chunks of another stage.`,
        );
      }
    }

    // Route-scoped static dependency leak check (production + configured)
    const leakResult = this.stages.leakCheck.enabled
      ? this.runLeakCheck(compilation, snapshot, declaringChunksByFile, report)
      : { leaks: [], otherRouteStaticUsages: [] };

    // Direct compile-time boundary check for `hydrateOn: 'never'` target files
    const boundaryDiagnostics = this.stages.boundaryCheck.enabled
      ? this.runBoundaryCheck(snapshot, report)
      : [];

    // Built-in zero-FOUC selective CSS classification (always enabled)
    const selectiveCssResult = classifySelectiveCss(snapshot);

    const result = this.render(
      compilation,
      snapshot,
      plan,
      routeManifest,
      routeRule,
      report,
      duplicates,
      leakResult,
      boundaryDiagnostics,
      selectiveCssResult,
    );
    this.checkPageBudgets(result.manifest, snapshot, report);
    return result;
  }

  private resolveTargetSourceFile(
    declaringRelFile: string,
    request: string,
  ): string | undefined {
    if (!request.startsWith('.')) {
      return undefined;
    }
    const baseDir = path.dirname(
      path.resolve(this.options.appDirectory, declaringRelFile),
    );
    const candidate = path.resolve(baseDir, request);
    const exts = [
      '',
      '.tsx',
      '.ts',
      '.jsx',
      '.js',
      '/index.tsx',
      '/index.ts',
      '/index.jsx',
      '/index.js',
    ];
    for (const ext of exts) {
      const full = `${candidate}${ext}`;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return path.relative(this.options.appDirectory, full);
      }
    }
    return undefined;
  }

  private loadLeakBaseline(): Set<string> {
    const baselinePath = this.stages.leakCheck.baseline;
    if (!baselinePath) return new Set();
    try {
      const full = path.resolve(this.options.appDirectory, baselinePath);
      const raw = JSON.parse(fs.readFileSync(full, 'utf-8'));
      if (Array.isArray(raw)) {
        return new Set(
          raw.map(item =>
            typeof item === 'string' ? item : `${item.scope}\0${item.module}`,
          ),
        );
      }
    } catch {
      // Missing baseline file starts empty.
    }
    return new Set();
  }

  private runLeakCheck(
    compilation: Compilation,
    snapshot: Snapshot,
    declaringChunksByFile: Map<string, ChunkId[]>,
    report: (message: string, level?: 'warn' | 'error') => void,
  ): {
    leaks: StaticLeakRecord[];
    otherRouteStaticUsages: OtherRouteStaticUsage[];
  } {
    const { chunkGraph, moduleGraph } = compilation;
    const mode = this.stages.leakCheck.mode;
    const allowlist = this.stages.leakCheck.allowlist;

    // 1. Flag `<StageBoundary>` directly wrapping a statically imported unsplit component
    for (const comp of snapshot.components ?? []) {
      if (comp.boundary === 'StageBoundary' && comp.staticChildRequest) {
        if (
          !matchesPatternList(comp.file, allowlist) &&
          !matchesPatternList(comp.staticChildRequest, allowlist)
        ) {
          report(
            `${comp.file}:${comp.line}: <StageBoundary> directly wraps statically imported "${comp.component}" (${comp.staticChildRequest}), so its code stays in the initial bundle. Use stagedComponent(() => import('${comp.staticChildRequest}'), { ... }) instead.`,
            mode,
          );
        }
      }
    }

    // 2. Build route/entry scoped initial chunk sets:
    //    - entry:<name> -> entry.initial
    //    - route:<name> -> entry.initial U route.chunks
    const scopeInitialChunks = new Map<string, Set<ChunkId>>();
    for (const [entryName, entry] of snapshot.entries) {
      scopeInitialChunks.set(`entry:${entryName}`, new Set(entry.initial));
    }
    for (const [routeName, route] of snapshot.routes) {
      const entry = snapshot.entries.get(route.entry);
      scopeInitialChunks.set(
        `route:${routeName}`,
        new Set([...(entry?.initial ?? []), ...route.chunks]),
      );
    }

    // 3. Unwrap ConcatenatedModule to map every chunkId -> relative module paths
    const chunkModules = new Map<ChunkId, Set<string>>();
    const staticIncoming = new Map<string, Set<string>>();
    const relOf = (res: string) =>
      path.relative(this.options.appDirectory, res);

    const recordStaticEdges = (mod: Module, targetRel: string) => {
      if (typeof moduleGraph?.getIncomingConnections !== 'function') return;
      for (const conn of moduleGraph.getIncomingConnections(mod)) {
        const depType = conn.dependency?.type ?? '';
        if (DYNAMIC_IMPORT_DEP_TYPES.test(depType)) {
          continue;
        }
        const originRes = getResourcePath(conn.originModule as Module);
        if (!originRes) continue;
        const originRel = relOf(originRes);
        if (originRel === targetRel) continue;
        let set = staticIncoming.get(targetRel);
        if (!set) {
          set = new Set();
          staticIncoming.set(targetRel, set);
        }
        set.add(originRel);
      }
    };

    for (const chunk of compilation.chunks) {
      if (chunk.id === undefined || chunk.id === null) continue;
      const modSet = new Set<string>();
      for (const mod of chunkGraph.getChunkModulesIterable(chunk)) {
        const res = getResourcePath(mod);
        if (res) {
          const rel = relOf(res);
          modSet.add(rel);
          recordStaticEdges(mod, rel);
        }
        const inner = (mod as { modules?: Module[] }).modules;
        if (Array.isArray(inner)) {
          for (const innerMod of inner) {
            const innerRes = getResourcePath(innerMod);
            if (!innerRes) continue;
            const innerRel = relOf(innerRes);
            modSet.add(innerRel);
            recordStaticEdges(innerMod, innerRel);
            recordStaticEdges(mod, innerRel);
          }
        }
      }
      chunkModules.set(chunk.id, modSet);
    }

    // 4. Collect all deferred `stagedComponent()` declarations and assign each
    //    to its owning route(s) or entry.
    const deferred: Array<{
      scope: string;
      targetModule: string;
      declaredAt: string;
    }> = [];

    for (const decl of snapshot.stageComponents ?? []) {
      // Immediate hydration (`immediate` / `true`) with SSR is not a deferred split
      if (
        decl.ssr !== false &&
        (decl.hydrateOn === undefined ||
          decl.hydrateOn === 'immediate' ||
          decl.hydrateOn === true)
      ) {
        continue;
      }
      const targetModule = this.resolveTargetSourceFile(
        decl.file,
        decl.request,
      );
      if (!targetModule) continue;

      const declaringChunks = declaringChunksByFile.get(decl.file) ?? [];
      const scopes = new Set<string>();
      for (const [entryName, entry] of snapshot.entries) {
        const reachableDecl = declaringChunks.filter(id =>
          entry.reachable.has(id),
        );
        if (!reachableDecl.length) continue;
        const inEntry = reachableDecl.some(id => entry.initial.has(id));
        if (inEntry) {
          scopes.add(`entry:${entryName}`);
        } else {
          const matchedRoutes = [...snapshot.routes]
            .filter(
              ([, r]) =>
                r.entry === entryName &&
                reachableDecl.every(id => r.reachable.has(id)),
            )
            .map(([rName]) => `route:${rName}`);
          if (matchedRoutes.length) {
            for (const s of matchedRoutes) scopes.add(s);
          } else {
            scopes.add(`entry:${entryName}`);
          }
        }
      }
      if (!scopes.size) {
        for (const entryName of snapshot.entries.keys()) {
          scopes.add(`entry:${entryName}`);
        }
      }
      for (const scope of scopes) {
        deferred.push({
          scope,
          targetModule,
          declaredAt: `${decl.file}:${decl.line}`,
        });
      }
    }

    const result = analyzeRouteScopedLeaks({
      scopeInitialChunks,
      chunkModules,
      staticIncoming,
      deferred,
      allowlist,
      baselineKeys: this.loadLeakBaseline(),
    });

    for (const leak of result.leaks) {
      report(
        `[leakCheck] ${leak.scope}: deferred module "${leak.module}" (declared at ${leak.declaredAt}) leaked into first-screen chunk "${leak.leakedIntoChunk}" via static chain: ${leak.shortestStaticChain.join(' -> ')}`,
        mode,
      );
    }

    return result;
  }

  private runBoundaryCheck(
    snapshot: Snapshot,
    report: (message: string, level?: 'warn' | 'error') => void,
  ): StageMacroDiagnostic[] {
    const mode = this.stages.boundaryCheck.mode;
    const allowlist = this.stages.boundaryCheck.allowlist;
    const allDiagnostics: StageMacroDiagnostic[] = [];
    const checkedFiles = new Set<string>();

    for (const decl of snapshot.stageComponents ?? []) {
      if (decl.hydrateOn !== 'never') continue;
      if (matchesPatternList(decl.file, allowlist)) continue;

      if (decl.clientCode === 'omit' && snapshot.routes.size > 1) {
        const diag: StageMacroDiagnostic = {
          level: 'warn',
          file: decl.file,
          line: decl.line,
          message: `${decl.file}:${decl.line}: stagedComponent() uses clientCode: "omit" in a multi-route app. Ensure this component is never mounted via client navigation or key remount, or omit clientCode to use the safe fallback chunk.`,
        };
        allDiagnostics.push(diag);
        report(`[boundaryCheck] ${diag.message}`, 'warn');
      }

      const targetRel = this.resolveTargetSourceFile(decl.file, decl.request);
      if (!targetRel || checkedFiles.has(targetRel)) continue;
      if (matchesPatternList(targetRel, allowlist)) continue;
      checkedFiles.add(targetRel);

      try {
        const full = path.resolve(this.options.appDirectory, targetRel);
        const source = fs.readFileSync(full, 'utf-8');
        const diags = inspectNeverComponentSource(source, targetRel, mode);
        for (const diag of diags) {
          allDiagnostics.push(diag);
          report(`[boundaryCheck] ${diag.message}`, diag.level);
        }
      } catch {
        // Ignore unreadable target files.
      }
    }

    return allDiagnostics;
  }

  private checkPageBudgets(
    manifest: ResourcePreloadPlan,
    snapshot: Snapshot,
    report: (message: string, level?: 'warn' | 'error') => void,
  ) {
    const { distDirectory } = this.options;
    if (!distDirectory || !manifest.budget) {
      return;
    }
    let tree: Record<string, NestedRoute[]>;
    try {
      tree = JSON.parse(
        fs.readFileSync(
          path.join(distDirectory, NESTED_ROUTE_SPEC_FILE),
          'utf-8',
        ),
      );
    } catch {
      return;
    }
    for (const [entryName, routes] of Object.entries(tree ?? {})) {
      const entry = snapshot.entries.get(entryName);
      if (!entry?.serverRendered || !Array.isArray(routes)) {
        continue;
      }
      const loaded = new Set<string>();
      for (const id of entry.initial) {
        const chunk = snapshot.chunks.get(id);
        for (const file of [...(chunk?.js ?? []), ...(chunk?.css ?? [])]) {
          loaded.add(file);
        }
      }
      const visit = (route: NestedRoute, chain: string[]) => {
        const ids = route.id ? [...chain, route.id] : chain;
        const children = route.children ?? [];
        if (children.length) {
          for (const child of children) {
            visit(child, ids);
          }
          return;
        }
        if (ids.length < 2) {
          return;
        }
        const pageLoaded = new Set(loaded);
        const pageStyles = new Set<string>();
        if (entry.streaming) {
          for (const id of ids) {
            const route = manifest.routes[id];
            for (const group of [
              ...(route?.declared ?? []),
              ...(route?.own ?? []),
              ...(route?.shared ?? []),
            ]) {
              for (const file of group.files) {
                if (file.a === 'style') {
                  pageLoaded.add(file.h);
                  pageStyles.add(file.h);
                }
              }
            }
          }
        }
        const { overflow } = selectMatchedResourcePreloads(
          manifest,
          entryName,
          ids,
          entry.streaming ? 'stream' : 'string',
          pageLoaded,
          pageStyles,
        );
        const declared = new Set(
          ids.flatMap(id =>
            (manifest.routes[id]?.declared ?? []).map(group => group.id),
          ),
        );
        const moved = overflow.filter(group => declared.has(group.id));
        if (moved.length) {
          const budget = manifest.budget!;
          report(
            `page "${ids[ids.length - 1]}": the entry, its layouts and the page together exceed the critical budget (${formatBytes(budget.size)}, ${budget.requests} requests); ${moved.length} chunks declared "critical" are prefetched at "visible" instead (${ids.join(' > ')}).`,
            this.stages.budgetMode === 'error' ? 'error' : 'warn',
          );
        }
      };
      for (const route of routes) {
        visit(route, []);
      }
    }
  }

  private readRouteManifest(compilation: Compilation) {
    const asset = compilation.getAsset(ROUTE_MANIFEST_FILE);
    if (!asset) {
      return undefined;
    }
    try {
      return JSON.parse(asset.source.source().toString()) as {
        routeAssets?: Record<string, unknown>;
        [key: string]: unknown;
      };
    } catch {
      return undefined;
    }
  }

  private collect(
    compilation: Compilation,
    prefix: string,
    routeManifest: ReturnType<ResourceStagesPlugin['readRouteManifest']>,
    report: (message: string, level?: 'warn' | 'error') => void,
  ): {
    snapshot: Snapshot;
    declaringChunksByFile: Map<string, ChunkId[]>;
  } {
    const { chunkGraph } = compilation;
    const getSize = (file: string) => {
      const asset = compilation.getAsset(file);
      if (!asset) {
        return 0;
      }
      const { contenthash } = asset.info;
      const hash = Array.isArray(contenthash)
        ? contenthash.join(' ')
        : contenthash;
      const key = hash ? `${file}\0${hash}` : undefined;
      let size = key ? this.sizeCache.get(key) : undefined;
      if (size === undefined) {
        size = gzipSync(asset.source.buffer()).length;
        if (key) {
          this.sizeCache.set(key, size);
        }
      }
      return size;
    };

    const getIntegrity = (file: string) => {
      const contenthash = compilation.getAsset(file)?.info.contenthash;
      const hashes = (
        Array.isArray(contenthash) ? contenthash : [contenthash]
      ).filter(
        (hash): hash is string =>
          typeof hash === 'string' && /^sha\d+-/.test(hash),
      );
      return hashes.length ? hashes.join(' ') : undefined;
    };

    const chunks = new Map<ChunkId, ChunkInfo>();
    const deferredComponentChunks = new Set<ChunkId>();
    for (const chunk of compilation.chunks) {
      const id = chunk.id;
      if (id === undefined || id === null) {
        continue;
      }
      const files = [...chunk.files].filter(
        file => !file.endsWith('.map') && !file.includes('.hot-update.'),
      );
      const js = files.filter(file => /\.[cm]?js$/.test(file));
      const css = files.filter(file => file.endsWith('.css'));
      const chunkName = chunk.name ?? undefined;
      if (
        chunkName &&
        (chunkName.startsWith(STAGE_CHUNK_PREFIX.ssr) ||
          chunkName.startsWith(STAGE_CHUNK_PREFIX.viewport) ||
          chunkName.startsWith(STAGE_CHUNK_PREFIX.never) ||
          chunkName.startsWith(STAGE_CHUNK_PREFIX.clientOnly))
      ) {
        deferredComponentChunks.add(id);
      }
      chunks.set(id, {
        id,
        name: chunkName,
        js: js.map(file => prefix + file),
        css: css.map(file => prefix + file),
        cssFiles: css,
        get size() {
          return [...js, ...css].reduce((sum, file) => sum + getSize(file), 0);
        },
        get fileSizes() {
          return Object.fromEntries(
            [...js, ...css].map(file => [prefix + file, getSize(file)]),
          );
        },
        get integrity() {
          const integrity: Record<string, string> = {};
          for (const file of [...js, ...css]) {
            const value = getIntegrity(file);
            if (value) {
              integrity[prefix + file] = value;
            }
          }
          return integrity;
        },
      });
    }

    const idsOf = (group: ChunkGroup) =>
      group.chunks
        .map(chunk => chunk.id ?? undefined)
        .filter((id): id is ChunkId => id !== undefined);

    const groupKey = (group: ChunkGroup) =>
      `${group.name ?? ''}|${idsOf(group).join(',')}`;
    const depthOf = new Map<string, number>();
    const reachableFrom = (
      root: ChunkGroup,
      depth?: number,
      visited = new Set<string>(),
    ) => {
      const reachable = new Set<ChunkId>();
      const queue: [ChunkGroup, number][] = [[root, 0]];
      while (queue.length) {
        const [group, level] = queue.shift()!;
        const key = groupKey(group);
        if (visited.has(key)) {
          continue;
        }
        visited.add(key);
        if (depth !== undefined) {
          const known = depthOf.get(key);
          if (known === undefined || level < known) {
            depthOf.set(key, level);
          }
        }
        for (const id of idsOf(group)) {
          reachable.add(id);
        }
        for (const child of group.childrenIterable) {
          queue.push([child, level + 1]);
        }
      }
      return reachable;
    };

    const entries = new Map<string, EntryInfo>();
    const groupsOfEntry = new Map<string, Set<string>>();
    for (const [name, entrypoint] of compilation.entrypoints) {
      const groups = new Set<string>();
      groupsOfEntry.set(name, groups);
      const asyncEntry = compilation.namedChunkGroups.get(`async-${name}`) as
        ChunkGroup | undefined;
      entries.set(name, {
        initial: new Set([
          ...idsOf(entrypoint as unknown as ChunkGroup),
          ...(asyncEntry ? idsOf(asyncEntry) : []),
        ]),
        reachable: reachableFrom(
          entrypoint as unknown as ChunkGroup,
          0,
          groups,
        ),
        serverRendered: this.options.isServerRendered(name),
        streaming: Boolean(this.options.isStreaming?.(name)),
      });
    }

    const routes = new Map<string, RouteInfo>();
    for (const name of Object.keys(routeManifest?.routeAssets ?? {})) {
      if (entries.has(name) || name.startsWith('async-')) {
        continue;
      }
      const group = compilation.namedChunkGroups.get(name) as
        ChunkGroup | undefined;
      if (!group || !this.isRouteGroup(group)) {
        continue;
      }
      const chunkIds = idsOf(group);
      const key = groupKey(group);
      const entry = [...groupsOfEntry].find(([, groups]) =>
        groups.has(key),
      )?.[0];
      if (!entry) {
        continue;
      }
      routes.set(name, {
        entry,
        chunks: chunkIds,
        own: new Set(
          group.chunks
            .filter(chunk => chunk.name === name)
            .map(chunk => chunk.id ?? undefined)
            .filter((id): id is ChunkId => id !== undefined),
        ),
        reachable: reachableFrom(group),
      });
    }

    const groupsByOrigin = new Map<string, ChunkGroup[]>();
    for (const group of compilation.chunkGroups) {
      if (group.isInitial()) {
        continue;
      }
      for (const origin of group.origins) {
        const resource = getResourcePath(origin.module);
        if (!resource || !origin.request) {
          continue;
        }
        const key = `${resource}\0${origin.request}`;
        groupsByOrigin.set(key, [...(groupsByOrigin.get(key) ?? []), group]);
      }
    }

    const concatenatedOf = new Map<string, Module>();
    for (const module of compilation.modules) {
      const inner = (module as { modules?: Module[] }).modules;
      if (!Array.isArray(inner)) {
        continue;
      }
      for (const item of inner) {
        const resource = getResourcePath(item);
        if (resource) {
          concatenatedOf.set(resource, module);
        }
      }
    }
    const chunksOfModule = (module: Module, resource: string) => {
      let modChunks = chunkGraph.getModuleChunks(module);
      const concatenated = concatenatedOf.get(resource);
      if (!modChunks.length && concatenated) {
        modChunks = chunkGraph.getModuleChunks(concatenated);
      }
      return modChunks
        .map(chunk => chunk.id ?? undefined)
        .filter((id): id is ChunkId => id !== undefined);
    };

    const declarations: DeclarationInfo[] = [];
    const components: NonNullable<Snapshot['components']> = [];
    const stageComponents: StageComponentDeclaration[] = [];
    const declaringChunksByFile = new Map<string, ChunkId[]>();
    const scanned = new Set<string>();

    for (const module of compilation.modules) {
      const resource = getResourcePath(module);
      if (
        !resource ||
        scanned.has(resource) ||
        !SOURCE_FILE.test(resource) ||
        !this.shouldScan(resource)
      ) {
        continue;
      }
      scanned.add(resource);
      const result = this.parse(resource);
      for (const warning of result.warnings) {
        report(warning);
      }
      const file = path.relative(this.options.appDirectory, resource);
      const declaringChunks = chunksOfModule(module, resource);
      if (result.components) components.push(...result.components);
      if (result.stageComponents?.length) {
        stageComponents.push(...result.stageComponents);
        declaringChunksByFile.set(file, declaringChunks);
      }
      if (!result.declarations.length) {
        continue;
      }
      for (const declaration of result.declarations) {
        const groups =
          groupsByOrigin.get(`${resource}\0${declaration.request}`) ?? [];
        const chunkIds = [...new Set(groups.flatMap(idsOf))];
        declarations.push({
          ...declaration,
          file,
          chunks: chunkIds,
          depth: Math.max(
            0,
            ...groups.map(group => depthOf.get(groupKey(group)) ?? 0),
          ),
          declaringChunks,
        });
      }
    }

    return {
      snapshot: {
        chunks,
        entries,
        routes,
        declarations,
        components,
        stageComponents,
        deferredComponentChunks,
      },
      declaringChunksByFile,
    };
  }

  private isRouteGroup(group: ChunkGroup) {
    const { internalDirectory } = this.options;
    if (!internalDirectory) {
      return true;
    }
    return group.origins.some(origin =>
      getResourcePath(origin.module)?.startsWith(internalDirectory),
    );
  }

  private shouldScan(resource: string) {
    if (!/[\\/]node_modules[\\/]/.test(resource)) {
      return true;
    }
    return matchesPatternList(resource, this.options.config.include ?? []);
  }

  private parse(resource: string): ReturnType<typeof parseStageDeclarations> {
    let mtime = 0;
    try {
      mtime = fs.statSync(resource).mtimeMs;
    } catch {
      return { declarations: [], warnings: [] };
    }
    const cached = this.parseCache.get(resource);
    if (cached && cached.mtime === mtime) {
      return cached.result;
    }
    const source = fs.readFileSync(resource, 'utf-8');
    const result = parseStageDeclarations(
      source,
      path.relative(this.options.appDirectory, resource),
      this.stages.known,
    );
    this.parseCache.set(resource, { mtime, result });
    return result;
  }

  private findDuplicateModules(
    compilation: Compilation,
    snapshot: Snapshot,
    plan: Plan,
  ) {
    const result = new Map<TargetPlan, Map<string, number>>();
    const chunkById = new Map<
      ChunkId,
      Compilation['chunks'] extends ReadonlySet<infer C> ? C : never
    >();
    for (const chunk of compilation.chunks) {
      if (chunk.id !== undefined && chunk.id !== null) {
        chunkById.set(chunk.id, chunk);
      }
    }
    const modulesOf = new Map<ChunkId, Set<string>>();
    const getModules = (id: ChunkId) => {
      let modules = modulesOf.get(id);
      if (!modules) {
        const chunk = chunkById.get(id);
        modules = new Set(
          chunk
            ? compilation.chunkGraph
                .getChunkModules(chunk)
                .map(module => getResourcePath(module) ?? '')
                .filter(Boolean)
            : [],
        );
        modulesOf.set(id, modules);
      }
      return modules;
    };
    for (const target of plan.targets) {
      const stagesOfModule = new Map<string, Set<string>>();
      const chunkStages: [ChunkId, string][] = [
        ...Object.entries(target.lists).flatMap(([stage, ids]) =>
          ids.map(id => [id, stage] as [ChunkId, string]),
        ),
        ...Object.entries(target.routeLists).flatMap(([stage, ids]) =>
          ids.map(id => [id, stage] as [ChunkId, string]),
        ),
      ];
      const criticalUrls = new Set(target.critical.map(item => item.h));
      for (const chunk of snapshot.chunks.values()) {
        if ([...chunk.js, ...chunk.css].some(file => criticalUrls.has(file))) {
          chunkStages.push([chunk.id, 'critical']);
        }
      }
      for (const [id, stage] of chunkStages) {
        for (const module of getModules(id)) {
          const stages = stagesOfModule.get(module) ?? new Set();
          stages.add(stage);
          stagesOfModule.set(module, stages);
        }
      }
      const counts = new Map<string, number>();
      for (const stages of stagesOfModule.values()) {
        if (stages.size > 1) {
          for (const stage of stages) {
            counts.set(stage, (counts.get(stage) ?? 0) + 1);
          }
        }
      }
      if (counts.size) {
        result.set(target, counts);
      }
    }
    return result;
  }

  private render(
    compilation: Compilation,
    snapshot: Snapshot,
    plan: Plan,
    routeManifest: ReturnType<ResourceStagesPlugin['readRouteManifest']>,
    routeRule: boolean,
    report: (message: string, level?: 'warn' | 'error') => void,
    duplicates: Map<TargetPlan, Map<string, number>>,
    leakResult: {
      leaks: StaticLeakRecord[];
      otherRouteStaticUsages: OtherRouteStaticUsage[];
    },
    boundaryDiagnostics: StageMacroDiagnostic[],
    selectiveCssResult?: ReturnType<typeof classifySelectiveCss>,
  ) {
    const { stages, options } = this;
    const finalCrossOrigin = compilation.outputOptions.crossOriginLoading;
    const crossOriginLoading =
      finalCrossOrigin === 'anonymous' || finalCrossOrigin === 'use-credentials'
        ? finalCrossOrigin
        : options.crossOriginLoading || undefined;
    const integrity = [...snapshot.chunks.values()].some(
      chunk => chunk.integrity && Object.keys(chunk.integrity).length,
    );
    const runtimeConfig = {
      o: stages.order,
      ...(options.bundleId ? { b: options.bundleId } : {}),
      ...(stages.manual.length ? { m: stages.manual } : {}),
      ...(Object.keys(stages.timeouts).length ? { t: stages.timeouts } : {}),
      ...(crossOriginLoading ? { x: crossOriginLoading } : {}),
      ...(integrity ? { z: 1 } : {}),
    };

    const files = new Map<string, string>();
    const staticJsDir = options.staticJsDir ?? 'static/js';
    const externalize = (
      name: string,
      payload: object,
      stageLists: TargetPlan['lists'][],
    ): [url: string, stage: string] => {
      const content = payloadScript(payload);
      const safeName = name.replace(/[^\w.-]/g, '_');
      const file = `${staticJsDir}/resource-stages/${safeName}${
        safeName === name ? '' : `-${contentHash(name)}`
      }${options.disableFilenameHash ? '' : `.${contentHash(content)}`}.js`;
      files.set(file, content);
      const { publicPath } = compilation
        .getStats()
        .toJson({ all: false, publicPath: true });
      const firstStage = stages.order.find(stage =>
        stageLists.some(lists => lists[stage]?.length),
      );
      return [
        normalizePublicPath(publicPath) + file,
        firstStage ?? stages.order[0],
      ];
    };
    const fits = (payload: object) =>
      gzipSync(serialize(payload)).length <= stages.inlineLimit;
    const lists = (target: TargetPlan, withRouteRule: boolean) => {
      const merged: Record<string, ChunkId[]> = {};
      for (const [stage, ids] of Object.entries(target.lists)) {
        merged[stage] = [...ids];
      }
      if (withRouteRule) {
        for (const [stage, ids] of Object.entries(target.routeLists)) {
          merged[stage] = [...(merged[stage] ?? []), ...ids];
        }
      }
      return merged;
    };
    const cssOf = (target: TargetPlan, merged: Record<string, ChunkId[]>) => {
      const css: Record<string, string[]> = {};
      for (const id of Object.values(merged).flat()) {
        if (target.css[String(id)]) {
          css[String(id)] = target.css[String(id)];
        }
      }
      return css;
    };

    const manifestRoutes: Record<string, Record<string, unknown>> = {};
    const routeTargets = plan.targets.filter(target => target.kind === 'route');
    for (const target of routeTargets) {
      const route: Record<string, unknown> = {};
      if (target.declaredCritical.length)
        route.declared = target.declaredCritical;
      if (target.ownCritical.length) route.own = target.ownCritical;
      if (target.sharedCritical.length) route.shared = target.sharedCritical;
      const declared = lists(target, false);
      const all = lists(target, true);
      const declaredPayload = { s: declared, k: cssOf(target, declared) };
      const allPayload = { s: all, k: cssOf(target, all) };
      if (Object.keys(declared).length) {
        if (fits(declaredPayload)) {
          route.s = declared;
          route.k = declaredPayload.k;
        } else {
          route.u = externalize(target.name, declaredPayload, [declared]);
          report(
            `route "${target.name}": its stage list is over ${formatBytes(stages.inlineLimit)} compressed and is loaded from a separate file after first paint.`,
          );
        }
      }
      if (Object.keys(target.routeLists).length) {
        route.rs = target.routeLists;
        if (route.u || !fits(allPayload)) {
          route.ur = externalize(`${target.name}-routes`, allPayload, [all]);
        } else {
          route.k = allPayload.k;
        }
      }
      manifestRoutes[target.name] = route;
    }

    const html = new Map<string, string>();
    const entries: Record<string, TargetPlan['critical']> = Object.create(null);
    for (const [entryName, entry] of snapshot.entries) {
      const target = plan.targets.find(
        item => item.kind === 'entry' && item.name === entryName,
      );
      const payload: Record<string, unknown> = { c: runtimeConfig };
      const preloads = target?.critical ?? [];
      if (entry.serverRendered && preloads.length) {
        entries[entryName] = preloads;
      }
      const noScript = [...entry.reachable].filter(id => {
        const chunk = snapshot.chunks.get(id);
        return chunk && !chunk.js.length;
      });
      if (noScript.length) {
        payload.d = noScript;
      }
      const elements: Record<
        string,
        { s: ChunkId[]; k?: Record<string, string[]> }
      > = {};
      for (const declaration of snapshot.declarations) {
        if (
          !(ELEMENT_STAGES as string[]).includes(declaration.stage) ||
          !declaration.declaringChunks.some(id => entry.reachable.has(id))
        ) {
          continue;
        }
        const ids = declaration.chunks.filter(id => !entry.initial.has(id));
        const css: Record<string, string[]> = {};
        for (const id of ids) {
          const chunk = snapshot.chunks.get(id);
          if (chunk?.css.length) {
            css[String(id)] = chunk.cssFiles ?? chunk.css;
          }
        }
        elements[getElementDeclarationKey(declaration.file, declaration.line)] =
          { s: ids, ...(Object.keys(css).length ? { k: css } : {}) };
      }
      if (Object.keys(elements).length) {
        payload.e = elements;
      }
      const entryLists = target ? lists(target, false) : {};
      const stageLists = [entryLists];
      if (noScript.length) {
        stageLists.push({ [stages.order[0]]: noScript });
      }
      if (target && Object.keys(entryLists).length) {
        payload.s = entryLists;
        const css = cssOf(target, entryLists);
        if (Object.keys(css).length) payload.k = css;
      }
      if (!entry.serverRendered) {
        const routeLists: Record<string, unknown> = {};
        for (const routeTarget of routeTargets) {
          if (routeTarget.entry !== entryName) continue;
          const merged = lists(routeTarget, false);
          const selected = new Set(routeTarget.critical.map(item => item.h));
          const critical: Record<string, [string, string, string?][]> = {};
          const css: Record<string, string[]> = {};
          for (const group of routeTarget.declaredCritical) {
            if (group.files.every(file => selected.has(file.h))) {
              critical[String(group.id)] = group.files.map(file =>
                file.i ? [file.h, file.a, file.i] : [file.h, file.a],
              );
            } else {
              (merged.visible ??= []).push(group.id);
              if (group.css) {
                css[String(group.id)] = group.css;
              }
            }
          }
          const hasCritical = Object.keys(critical).length > 0;
          if (Object.keys(merged).length || hasCritical) {
            if (Object.keys(merged).length) {
              stageLists.push(merged);
            }
            routeLists[routeTarget.name] = {
              ...(Object.keys(merged).length
                ? { s: merged, k: { ...cssOf(routeTarget, merged), ...css } }
                : {}),
              ...(hasCritical ? { p: critical } : {}),
            };
          }
        }
        if (Object.keys(routeLists).length) {
          payload.r = routeLists;
        }
      }
      let inline: Record<string, unknown> = payload;
      if (!fits(payload)) {
        const { c, e, ...rest } = payload;
        inline = {
          c,
          ...(e ? { e } : {}),
          u: externalize(`entry-${entryName}`, rest, stageLists),
        };
        report(
          `entry "${entryName}": its stage list is over ${formatBytes(stages.inlineLimit)} compressed and is loaded from a separate file after first paint.`,
        );
      }
      const nonce = options.nonce
        ? ` nonce="${escapeAttribute(options.nonce)}"`
        : '';
      const seen = new Set<string>();
      const preloadTags = preloads
        .filter(item => !seen.has(item.h) && Boolean(seen.add(item.h)))
        .map(item => renderPreloadTag(item, crossOriginLoading, options.nonce))
        .join('');
      html.set(
        entryName,
        `${preloadTags}<script${nonce}>${payloadScript(inline)}</script>`,
      );
    }

    const manifest = {
      version: 1 as const,
      routeRule,
      budget: plan.budget,
      entries,
      routes: manifestRoutes,
      ...(selectiveCssResult
        ? {
            selectiveCss: {
              enabled: true,
              clientOnly: selectiveCssResult.clientOnlyGlobal,
              routes: selectiveCssResult.routes,
            },
          }
        : {}),
    };

    const reportFile = {
      version: 1,
      network: stages.network,
      order: ['critical', ...stages.order],
      routeChunks: [
        ...new Set(
          [...snapshot.routes.values()].flatMap(route => route.chunks),
        ),
      ],
      targets: plan.targets.map(target => ({
        kind: target.kind,
        name: target.name,
        entry: target.entry,
        stats: target.stats,
        duplicates: Object.fromEntries(duplicates.get(target) ?? []),
      })),
      components: snapshot.components,
      stageComponents: snapshot.stageComponents,
      leaks: leakResult.leaks,
      otherRouteStaticUsages: leakResult.otherRouteStaticUsages,
      boundaryDiagnostics,
      ...(selectiveCssResult
        ? { cssClassification: selectiveCssResult.audit }
        : {}),
      declarations: plan.declarations.map(item => ({
        file: item.file,
        line: item.line,
        request: item.request,
        stage: item.stage,
        level: item.level,
        depth: item.depth,
        chunks: item.chunks.map(id => {
          const chunk = snapshot.chunks.get(id);
          return {
            id,
            files: chunk ? [...chunk.js, ...chunk.css] : [],
            size: chunk?.size ?? 0,
          };
        }),
      })),
    };

    return { html, manifest, files, reportFile, routeManifest };
  }

  private emitFiles(
    compilation: Compilation,
    result: NonNullable<ReturnType<ResourceStagesPlugin['run']>>,
    RawSource: typeof Rspack.sources.RawSource,
  ) {
    for (const [file, content] of result.files) {
      compilation.emitAsset(file, new RawSource(content));
    }
    if (result.routeManifest) {
      compilation.updateAsset(
        ROUTE_MANIFEST_FILE,
        new RawSource(
          JSON.stringify(
            { ...result.routeManifest, resourceStages: result.manifest },
            null,
            2,
          ),
        ),
      );
    }
    const content = JSON.stringify(result.reportFile, null, 2);
    if (compilation.getAsset(RESOURCE_STAGES_REPORT_FILE)) {
      compilation.updateAsset(
        RESOURCE_STAGES_REPORT_FILE,
        new RawSource(content),
      );
    } else {
      compilation.emitAsset(
        RESOURCE_STAGES_REPORT_FILE,
        new RawSource(content),
      );
    }
  }
}
