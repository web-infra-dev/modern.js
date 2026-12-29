import fs from 'fs';
import type { Rspack } from '@modern-js/app-tools';
import { earlyActionScript } from './earlyActions';

const PLUGIN_NAME = 'ModernjsAutoEventReplayPlugin';
const PLACEHOLDER = '<!--modern-auto-event-replay-->';
const USE_EARLY_ACTION_MODULE =
  /[\\/]core[\\/]progressive[\\/]useEarlyAction\.[cm]?[jt]s$/;
const STAGE_FACADE_MODULE =
  /[\\/](?:exports[\\/]stage|client[\\/]stage|core[\\/]progressive[\\/](?:useEarlyAction|actions))\.[cm]?[jt]s$/;
const USE_EARLY_ACTION_IDENT = /\buseEarlyAction\b/;

type Compiler = Rspack.Compiler;
type Compilation = Rspack.Compilation;
type ChunkGroup = Compilation['chunkGroups'][number];
type Module = Compilation['modules'] extends ReadonlySet<infer M> ? M : never;

export interface AutoEventReplayPluginOptions {
  HtmlBundlerPlugin: typeof Rspack.HtmlRspackPlugin;
  isServerRendered: (entryName: string) => boolean;
  nonce?: string;
}

const getResourcePath = (
  module: Module | null | undefined,
): string | undefined => {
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

const readModuleText = (mod: Module, resource?: string): string | undefined => {
  try {
    const orig = (
      mod as {
        originalSource?: () => { source?: () => string | Buffer } | null;
      }
    ).originalSource?.();
    const raw = orig?.source?.();
    if (typeof raw === 'string') {
      return raw;
    }
    if (Buffer.isBuffer(raw)) {
      return raw.toString('utf-8');
    }
  } catch {
    // Fallback to disk read below.
  }
  if (resource) {
    try {
      return fs.readFileSync(resource, 'utf-8');
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * Inspect an entry's reachable chunks and ModuleGraph to determine whether
 * `useEarlyAction` is actually referenced by that entry.
 */
export function entryUsesEarlyAction(
  compilation: Compilation,
  entryName: string,
): boolean {
  const entrypoint = compilation.entrypoints.get(entryName) as
    (ChunkGroup & { options?: { runtime?: string | string[] } }) | undefined;
  if (!entrypoint) {
    return false;
  }

  const asyncEntry = compilation.namedChunkGroups.get(`async-${entryName}`) as
    ChunkGroup | undefined;

  const reachableChunks = new Set<ChunkGroup['chunks'][number]>();
  const visitedGroups = new Set<ChunkGroup>();
  const queue: ChunkGroup[] = [entrypoint, ...(asyncEntry ? [asyncEntry] : [])];
  while (queue.length) {
    const group = queue.shift()!;
    if (visitedGroups.has(group)) {
      continue;
    }
    visitedGroups.add(group);
    for (const chunk of group.chunks) {
      reachableChunks.add(chunk);
    }
    if (group.childrenIterable) {
      for (const child of group.childrenIterable) {
        queue.push(child);
      }
    }
  }

  const { chunkGraph, moduleGraph } = compilation;
  const entryModules = new Set<Module>();
  const earlyActionModules: Module[] = [];

  for (const chunk of reachableChunks) {
    for (const mod of chunkGraph.getChunkModulesIterable(chunk)) {
      entryModules.add(mod);
      const res = getResourcePath(mod);
      if (res && USE_EARLY_ACTION_MODULE.test(res)) {
        earlyActionModules.push(mod);
      }
      const inner = (mod as { modules?: Module[] }).modules;
      if (Array.isArray(inner)) {
        for (const innerMod of inner) {
          entryModules.add(innerMod);
          const innerRes = getResourcePath(innerMod);
          if (innerRes && USE_EARLY_ACTION_MODULE.test(innerRes)) {
            earlyActionModules.push(innerMod);
          }
        }
      }
    }
  }

  if (!earlyActionModules.length) {
    return false;
  }

  const isProd = compilation.options?.mode === 'production';
  const runtime = entrypoint.options?.runtime;

  for (const mod of earlyActionModules) {
    if (typeof moduleGraph?.getUsedExports === 'function') {
      const used = (
        moduleGraph.getUsedExports as (
          m: Module,
          r?: unknown,
        ) => boolean | Set<string> | null | undefined
      )(mod, runtime);
      if (used === false) {
        continue;
      }
      if (used instanceof Set) {
        if (!used.has('useEarlyAction')) {
          continue;
        }
        return true;
      }
      if (isProd && used === true) {
        return true;
      }
    }

    // Walk incoming connections (crossing re-export facades such as
    // `@modern-js/runtime/stage`, `@edenx/runtime/stage`, `@piajs/kit/stage`)
    // to confirm a consumer module inside this entry actually references
    // `useEarlyAction` (guards dev builds where unused re-exports are not pruned).
    if (typeof moduleGraph?.getIncomingConnections === 'function') {
      const seen = new Set<Module>([mod]);
      const work: Module[] = [mod];
      while (work.length) {
        const current = work.shift()!;
        for (const conn of moduleGraph.getIncomingConnections(current)) {
          const origin = conn.originModule as Module | null | undefined;
          if (!origin) {
            continue;
          }
          const originRes = getResourcePath(origin);
          if (originRes && STAGE_FACADE_MODULE.test(originRes)) {
            if (!seen.has(origin)) {
              seen.add(origin);
              work.push(origin);
            }
            continue;
          }
          if (!entryModules.has(origin)) {
            continue;
          }
          const depIds = (
            conn.dependency as { ids?: string[] } | null | undefined
          )?.ids;
          if (Array.isArray(depIds) && depIds.length > 0) {
            if (depIds.includes('useEarlyAction')) {
              return true;
            }
            continue;
          }
          const text = readModuleText(origin, originRes);
          if (!text || USE_EARLY_ACTION_IDENT.test(text)) {
            return true;
          }
        }
      }
    } else if (isProd) {
      return true;
    }
  }

  return false;
}

/**
 * Rspack plugin backing `performance.stagedRendering.eventReplay: 'auto'`.
 * Injects the inline early-action capture script ONLY into SSR entries whose
 * reachable ModuleGraph actually references `useEarlyAction` (0 bytes for all
 * other entries).
 */
export class AutoEventReplayPlugin {
  readonly name = PLUGIN_NAME;

  private options: AutoEventReplayPluginOptions;

  constructor(options: AutoEventReplayPluginOptions) {
    this.options = options;
  }

  apply(compiler: Compiler) {
    const { target } = compiler.options;
    const targets = Array.isArray(target) ? target : [target];
    if (targets.some(t => typeof t === 'string' && /node|webworker/.test(t))) {
      return;
    }

    const { Compilation, sources } = compiler.rspack;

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

      compilation.hooks.processAssets.tap(
        {
          name: PLUGIN_NAME,
          stage: Compilation.PROCESS_ASSETS_STAGE_REPORT + 1,
        },
        () => {
          const entryMatched = new Map<string, boolean>();
          const shouldInjectForEntry = (entry: string): boolean => {
            if (!entryMatched.has(entry)) {
              entryMatched.set(
                entry,
                this.options.isServerRendered(entry) &&
                  entryUsesEarlyAction(compilation, entry),
              );
            }
            return entryMatched.get(entry)!;
          };

          for (const [htmlName, entries] of htmlNames) {
            const asset = compilation.getAsset(htmlName);
            if (!asset) {
              continue;
            }
            const html = asset.source.source().toString();
            if (!html.includes(PLACEHOLDER)) {
              continue;
            }
            const inject = entries.some(shouldInjectForEntry);
            const script = inject ? earlyActionScript(this.options.nonce) : '';
            compilation.updateAsset(
              htmlName,
              new sources.RawSource(html.replace(PLACEHOLDER, () => script)),
            );
          }
        },
      );
    });
  }
}
