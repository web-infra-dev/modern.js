import {
  type ResourcePreload as PreloadItem,
  type ResourcePreloadGroup,
  type SizedResourcePreload,
  selectResourcePreloads,
} from '@modern-js/utils/universal';
import type { ComponentTiming, StageComponentDeclaration } from './parse';
import {
  ELEMENT_STAGES,
  type NormalizedResourceStages,
  estimateDownloadTime,
  parseSize,
} from './config';

export type ChunkId = string | number;

export interface ChunkInfo {
  id: ChunkId;
  /** Chunk name when assigned (e.g. `stage_ssr_xxx`, `stage_csr_xxx`). */
  name?: string;
  /** JS files, with the public path. */
  js: string[];
  /** CSS files, with the public path. */
  css: string[];
  /**
   * CSS files without the public path, for the stage lists: the browser adds
   * the public path of the bundler runtime, which also covers
   * `assetPrefix: 'auto'` and a public path changed at runtime.
   */
  cssFiles?: string[];
  /** Compressed bytes of all files. */
  size: number;
  /** Compressed bytes by file URL. */
  fileSizes?: Record<string, number>;
  /**
   * File URL -> `integrity` of the file, when the build outputs Subresource
   * Integrity hashes (`security.sri`).
   */
  integrity?: Record<string, string>;
}

export interface EntryInfo {
  /** Chunks the entry loads with `<script>` / `<link>`. */
  initial: Set<ChunkId>;
  /** Every chunk reachable from the entry. */
  reachable: Set<ChunkId>;
  /** The server renders the entry, so it adds the route lists per request. */
  serverRendered: boolean;
  /** Streaming SSR, the only mode that applies the route JS rule. */
  streaming?: boolean;
}

export interface RouteInfo {
  entry: string;
  /** Chunks of the route's chunk group, in group order. */
  chunks: ChunkId[];
  /** Chunks named after the route, i.e. the route module itself. */
  own: Set<ChunkId>;
  /** Every chunk reachable from the route's chunk group. */
  reachable: Set<ChunkId>;
}

export interface DeclarationInfo {
  stage: string;
  file: string;
  line: number;
  request: string;
  /** Chunks of the async chunk group(s) the `import()` creates. */
  chunks: ChunkId[];
  /** Async levels from the entry to the declared chunk group. */
  depth: number;
  /** Chunks that contain the declaring module. */
  declaringChunks: ChunkId[];
}

export interface Snapshot {
  components?: ComponentTiming[];
  stageComponents?: StageComponentDeclaration[];
  /** Non-prefetched deferred `stage.component()` chunks blocked from auto-preload. */
  deferredComponentChunks?: Set<ChunkId>;
  chunks: Map<ChunkId, ChunkInfo>;
  entries: Map<string, EntryInfo>;
  routes: Map<string, RouteInfo>;
  declarations: DeclarationInfo[];
}

export type { PreloadItem };

export interface StageStats {
  bytes: number;
  requests: number;
  depth: number;
  time: number;
}

export interface TargetPlan {
  kind: 'entry' | 'route';
  name: string;
  entry: string;
  /** Preloads within this target's budget, used for build diagnostics. */
  critical: SizedResourcePreload[];
  /** Critical candidates combined with the rest of the page on the server. */
  declaredCritical: ResourcePreloadGroup[];
  ownCritical: ResourcePreloadGroup[];
  sharedCritical: ResourcePreloadGroup[];
  /** Declared stage -> chunk ids. */
  lists: Record<string, ChunkId[]>;
  /** Route JS the route rule moved to a later stage. */
  routeLists: Record<string, ChunkId[]>;
  /** Chunk id in the lists -> URLs of its CSS files. */
  css: Record<string, string[]>;
  stats: Record<string, StageStats>;
}

export interface Plan {
  targets: TargetPlan[];
  warnings: string[];
  /** Hard build errors when `budgetMode: 'error'` is configured. */
  errors: string[];
  /** Duplicate modules are filled in by the caller, which owns the module graph. */
  declarations: (DeclarationInfo & { level: string[] })[];
  /** Budget of the HTML preloads of a page. */
  budget: { size: number; requests: number };
}

const DEFAULT_CRITICAL_REQUESTS = 8;

/** Rank of a stage in download order; `critical` first. */
export const createStageRank = (order: string[]) => (stage: string) =>
  stage === 'critical'
    ? 0
    : order.indexOf(stage) + 1 || Number.MAX_SAFE_INTEGER;

const toPreloads = (
  chunk: ChunkInfo,
  { low = false, css = true }: { low?: boolean; css?: boolean } = {},
): ResourcePreloadGroup => {
  const { integrity } = chunk;
  const toItem = (h: string, a: PreloadItem['a']): SizedResourcePreload => ({
    h,
    a,
    b:
      chunk.fileSizes?.[h] ?? chunk.size / (chunk.js.length + chunk.css.length),
    ...(low ? { l: 1 as const } : {}),
    ...(integrity?.[h] ? { i: integrity[h] } : {}),
  });
  return {
    id: chunk.id,
    files: [
      ...chunk.js.map(h => toItem(h, 'script')),
      ...(css ? chunk.css.map(h => toItem(h, 'style')) : []),
    ],
    ...(css && chunk.css.length ? { css: chunk.cssFiles ?? chunk.css } : {}),
  };
};

export const getCriticalBudget = (stages: NormalizedResourceStages) => {
  const configured = stages.config.budget?.critical;
  const derived = Math.round(
    (stages.network.downlink * 1_000_000 * (stages.firstPaintTarget / 3)) /
      8 /
      1000,
  );
  return {
    size: parseSize(configured?.size) ?? derived,
    requests: configured?.requests ?? DEFAULT_CRITICAL_REQUESTS,
  };
};

const compareDeclarations = (a: DeclarationInfo, b: DeclarationInfo) =>
  a.depth - b.depth ||
  (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
  a.line - b.line ||
  (a.request < b.request ? -1 : a.request > b.request ? 1 : 0);

export const planResourceStages = (
  snapshot: Snapshot,
  stages: NormalizedResourceStages,
  options: {
    routeRule: boolean;
    /** No HTML preloads (`assetPrefix: 'auto'`): `critical` goes to the first stage. */
    noPreload?: boolean;
  },
): Plan => {
  const warnings: string[] = [];
  const errors: string[] = [];
  const rank = createStageRank(stages.order);
  const elementStages = new Set<string>(ELEMENT_STAGES);
  const deferredProtected =
    snapshot.deferredComponentChunks ?? new Set<ChunkId>();

  type Target = {
    plan: TargetPlan;
    /** Chunk id -> declared stage. */
    declared: Map<ChunkId, string>;
    depth: Map<string, number>;
  };
  const targets = new Map<string, Target>();
  const getTarget = (kind: 'entry' | 'route', name: string, entry: string) => {
    const key = `${kind}:${name}`;
    let target = targets.get(key);
    if (!target) {
      target = {
        plan: {
          kind,
          name,
          entry,
          critical: [],
          declaredCritical: [],
          ownCritical: [],
          sharedCritical: [],
          lists: {},
          routeLists: {},
          css: {},
          stats: {},
        },
        declared: new Map(),
        depth: new Map(),
      };
      targets.set(key, target);
    }
    return target;
  };

  const declarations: Plan['declarations'] = [];
  for (const declaration of [...snapshot.declarations].sort(
    compareDeclarations,
  )) {
    const level: string[] = [];
    declarations.push({ ...declaration, level });
    if (!declaration.chunks.length) {
      warnings.push(
        `${declaration.file}:${declaration.line}: import('${declaration.request}') is not split into a separate chunk, so stagedImport.${declaration.stage} has no effect.`,
      );
      continue;
    }
    const isElementStage = elementStages.has(declaration.stage);

    for (const [entryName, entry] of snapshot.entries) {
      const declaring = declaration.declaringChunks.filter(id =>
        entry.reachable.has(id),
      );
      if (!declaring.length) {
        continue;
      }
      // Report when every chunk of a staged declaration was statically pulled
      // into `entry.initial` instead of silently skipping (`plan.ts:293`).
      if (declaration.chunks.every(id => entry.initial.has(id))) {
        warnings.push(
          `${declaration.file}:${declaration.line}: import('${declaration.request}') is already bundled into initial entry "${entryName}" (likely via a static import), so stage "${declaration.stage}" has no effect.`,
        );
        continue;
      }
      const inEntryChunks = declaring.some(id => entry.initial.has(id));
      const routeNames = inEntryChunks
        ? []
        : [...snapshot.routes]
            .filter(
              ([, route]) =>
                route.entry === entryName &&
                declaring.every(id => route.reachable.has(id)),
            )
            .map(([name]) => name);
      const ownerKeys: ['entry' | 'route', string][] = routeNames.length
        ? routeNames.map(name => ['route', name])
        : [['entry', entryName]];
      if (isElementStage) {
        for (const [kind, name] of ownerKeys) {
          level.push(`${kind}:${name}`);
        }
        continue;
      }
      const owners = ownerKeys.map(([kind, name]) =>
        getTarget(kind, name, entryName),
      );
      for (const owner of owners) {
        level.push(`${owner.plan.kind}:${owner.plan.name}`);
        for (const chunkId of declaration.chunks) {
          if (entry.initial.has(chunkId)) {
            continue;
          }
          const current = owner.declared.get(chunkId);
          if (!current || rank(declaration.stage) < rank(current)) {
            owner.declared.set(chunkId, declaration.stage);
          }
        }
        owner.depth.set(
          declaration.stage,
          Math.max(owner.depth.get(declaration.stage) ?? 0, declaration.depth),
        );
      }
    }
  }

  for (const target of targets.values()) {
    if (target.plan.kind !== 'route') {
      continue;
    }
    const entryTarget = targets.get(`entry:${target.plan.entry}`);
    if (!entryTarget) {
      continue;
    }
    for (const [chunkId, stage] of target.declared) {
      const entryStage = entryTarget.declared.get(chunkId);
      if (entryStage && rank(entryStage) <= rank(stage)) {
        target.declared.delete(chunkId);
      }
    }
  }

  const budget = options.noPreload
    ? { size: 0, requests: 0 }
    : getCriticalBudget(stages);
  if (options.routeRule) {
    const routeConfig =
      typeof stages.config.streamingRoutePreload === 'object'
        ? stages.config.streamingRoutePreload
        : {};
    for (const [routeName, route] of snapshot.routes) {
      const override = routeConfig[routeName];
      if (override === false) {
        continue;
      }
      const entry = snapshot.entries.get(route.entry);
      if (!entry?.serverRendered || !entry.streaming) {
        continue;
      }
      const target = getTarget('route', routeName, route.entry);
      const entryTarget = targets.get(`entry:${route.entry}`);
      const ordered = [
        ...route.chunks.filter(id => route.own.has(id)),
        ...route.chunks.filter(id => !route.own.has(id)),
      ];
      for (const chunkId of ordered) {
        const chunk = snapshot.chunks.get(chunkId);
        // Reverse preload guard: never auto-preload non-prefetched deferred
        // `stage.component()` chunks via `streamingRoutePreload`.
        if (
          !chunk ||
          entry?.initial.has(chunkId) ||
          deferredProtected.has(chunkId) ||
          target.declared.get(chunkId) === 'critical' ||
          entryTarget?.declared.get(chunkId) === 'critical'
        ) {
          continue;
        }
        const stage = override || 'critical';
        if (stage === 'critical') {
          if (chunk.js.length) {
            const groups = route.own.has(chunkId)
              ? target.plan.ownCritical
              : target.plan.sharedCritical;
            groups.push(toPreloads(chunk, { low: true, css: false }));
          }
        } else {
          const declared = target.declared.get(chunkId);
          if (declared && rank(declared) <= rank(stage)) {
            continue;
          }
          (target.plan.routeLists[stage] ??= []).push(chunkId);
        }
      }
    }
  }

  const strictCriticalBudget =
    stages.budgetMode === 'warn' || stages.budgetMode === 'error';

  for (const target of targets.values()) {
    const { plan } = target;
    const css: Record<string, string[]> = {};
    const byStage = new Map<string, ChunkId[]>();
    for (const [chunkId, stage] of target.declared) {
      const chunk = snapshot.chunks.get(chunkId);
      if (!chunk) {
        continue;
      }
      if (stage === 'critical') {
        plan.declaredCritical.push(toPreloads(chunk));
        continue;
      }
      (plan.lists[stage] ??= []).push(chunkId);
      if (chunk.css.length) {
        css[String(chunkId)] = chunk.cssFiles ?? chunk.css;
      }
      byStage.set(stage, [...(byStage.get(stage) ?? []), chunkId]);
    }

    let preloads: SizedResourcePreload[];
    let overflow: ResourcePreloadGroup[];

    if (strictCriticalBudget && !options.noPreload) {
      // Never silently downgrade explicitly declared `critical` modules; keep
      // them in HTML preload and emit a warn/error diagnostic if over budget.
      const declaredFiles: SizedResourcePreload[] = [];
      const seenDeclared = new Set<string>();
      for (const group of plan.declaredCritical) {
        for (const file of group.files) {
          if (!seenDeclared.has(file.h)) {
            seenDeclared.add(file.h);
            declaredFiles.push(file);
          }
        }
      }
      const declaredBytes = declaredFiles.reduce((s, f) => s + f.b, 0);
      const declaredRequests = declaredFiles.length;
      if (declaredBytes > budget.size || declaredRequests > budget.requests) {
        const msg = `${plan.kind} "${plan.name}": explicitly declared "critical" chunks (${formatBytes(declaredBytes)}, ${declaredRequests} requests) exceed the critical budget (${formatBytes(budget.size)}, ${budget.requests} requests). Kept as critical without silent downgrade.`;
        if (stages.budgetMode === 'error') {
          errors.push(msg);
        } else {
          warnings.push(msg);
        }
      }
      const routeSelection = selectResourcePreloads(
        [...plan.ownCritical, ...plan.sharedCritical],
        budget,
        seenDeclared,
        declaredFiles,
      );
      preloads = [...declaredFiles, ...routeSelection.preloads];
      overflow = routeSelection.overflow;
    } else {
      const selection = selectResourcePreloads(
        [...plan.declaredCritical, ...plan.ownCritical, ...plan.sharedCritical],
        budget,
      );
      preloads = selection.preloads;
      overflow = selection.overflow;
    }

    plan.critical = preloads;
    if (plan.kind === 'entry') {
      for (const group of overflow) {
        (plan.lists.visible ??= []).push(group.id);
        if (group.css) {
          css[String(group.id)] = group.css;
        }
      }
    }
    if (overflow.length) {
      byStage.set('visible', [
        ...(byStage.get('visible') ?? []),
        ...overflow.map(group => group.id),
      ]);
      const declarationsOverBudget = overflow.filter(group =>
        plan.declaredCritical.includes(group),
      ).length;
      const routeJsOverBudget = overflow.length - declarationsOverBudget;
      const fallback =
        plan.kind === 'entry'
          ? 'are prefetched at "visible" instead'
          : 'are prefetched at "visible" instead when the page has no room left for them';
      if (!options.noPreload && declarationsOverBudget) {
        warnings.push(
          `${plan.kind} "${plan.name}": ${declarationsOverBudget} chunks declared "critical" exceed the critical budget (${formatBytes(budget.size)}, ${budget.requests} requests) and ${fallback}.`,
        );
      }
      if (!options.noPreload && routeJsOverBudget) {
        warnings.push(
          `${plan.kind} "${plan.name}": ${routeJsOverBudget} route JS chunks exceed the critical budget (${formatBytes(budget.size)}, ${budget.requests} requests) and ${fallback}.`,
        );
      }
    }
    for (const [stage, chunkIds] of Object.entries(plan.routeLists)) {
      for (const chunkId of chunkIds) {
        const chunk = snapshot.chunks.get(chunkId);
        if (chunk?.css.length) {
          css[String(chunkId)] = chunk.cssFiles ?? chunk.css;
        }
      }
      byStage.set(stage, [...(byStage.get(stage) ?? []), ...chunkIds]);
    }
    plan.css = css;

    if (preloads.length) {
      byStage.set('critical', []);
    }
    for (const [stage, chunkIds] of byStage) {
      const chunks = [...new Set(chunkIds)]
        .map(id => snapshot.chunks.get(id))
        .filter((chunk): chunk is ChunkInfo => Boolean(chunk));
      const bytes =
        stage === 'critical'
          ? preloads.reduce((sum, file) => sum + file.b, 0)
          : chunks.reduce((sum, chunk) => sum + chunk.size, 0);
      const requests =
        stage === 'critical'
          ? preloads.length
          : chunks.reduce(
              (sum, chunk) => sum + chunk.js.length + chunk.css.length,
              0,
            );
      plan.stats[stage] = {
        bytes,
        requests,
        depth: target.depth.get(stage) ?? 0,
        time: estimateDownloadTime(bytes, requests, stages.network, 4),
      };
    }
  }

  return {
    targets: [...targets.values()].map(target => target.plan),
    warnings,
    errors,
    declarations,
    budget,
  };
};

/** Budget warnings of one target. */
export const checkBudgets = (
  plan: TargetPlan,
  stages: NormalizedResourceStages,
  entryInitialBytes: number,
  entryInitialRequests = 0,
): string[] => {
  const warnings: string[] = [];
  const label =
    plan.kind === 'entry' ? `entry "${plan.name}"` : `route "${plan.name}"`;
  const critical = getCriticalBudget(stages);
  for (const [stage, stats] of Object.entries(plan.stats)) {
    const configured = stages.config.budget?.[stage];
    const size =
      stage === 'critical' ? critical.size : parseSize(configured?.size);
    const requests =
      stage === 'critical' ? critical.requests : configured?.requests;
    if (size !== undefined && stats.bytes > size) {
      warnings.push(
        `${label}: stage "${stage}" downloads ${formatBytes(stats.bytes)}, over the budget of ${formatBytes(size)}.`,
      );
    }
    if (requests !== undefined && stats.requests > requests) {
      warnings.push(
        `${label}: stage "${stage}" makes ${stats.requests} requests, over the budget of ${requests}.`,
      );
    }
    if (configured?.depth !== undefined && stats.depth > configured.depth) {
      warnings.push(
        `${label}: stage "${stage}" loads chunks ${stats.depth} async levels deep, over the budget of ${configured.depth}.`,
      );
    }
  }
  const criticalStats = plan.stats.critical;
  if (criticalStats) {
    const time = estimateDownloadTime(
      criticalStats.bytes + entryInitialBytes,
      criticalStats.requests + entryInitialRequests,
      stages.network,
    );
    if (time > stages.firstPaintTarget) {
      warnings.push(
        `${label}: the entry files and "critical" take about ${time} ms to download on the target network, over the first paint target of ${stages.firstPaintTarget} ms.`,
      );
    }
  }
  return warnings;
};

export const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} kB`;
