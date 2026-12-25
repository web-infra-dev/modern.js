import fs from 'node:fs';
import path from 'node:path';
import type {
  DiscoveryOptions,
  DiscoverySnapshotOptions,
  DiscoveryStrategy,
  PluginOptions,
} from '../types';

const RESOLVER_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

export interface ResolvedDiscoverySetup {
  enabled: boolean;
  resolverPath?: string;
  autoRoutes: boolean;
  strategy?: DiscoveryStrategy;
  snapshot?: DiscoverySnapshotOptions;
  idleTimeoutMs?: number;
  maxDepth?: number;
  timeoutMs?: number;
  strictSid?: boolean;
  prefetch: boolean;
}

export function resolveDiscoveryOptions(
  discovery: PluginOptions['discovery'],
  appDirectory: string,
): ResolvedDiscoverySetup {
  if (!discovery) {
    return { enabled: false, autoRoutes: true, prefetch: false };
  }
  const opts: DiscoveryOptions =
    typeof discovery === 'string'
      ? { resolver: discovery }
      : typeof discovery === 'object'
        ? discovery
        : {};
  let resolverPath: string | undefined;
  if (opts.resolver) {
    const base = path.resolve(appDirectory, opts.resolver);
    const matched = RESOLVER_EXTENSIONS.map(ext => `${base}${ext}`).find(
      candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    );
    if (!matched) {
      throw new Error(
        `[Modern.js Module Federation] Discovery resolver module not found: ${base}`,
      );
    }
    resolverPath = matched;
  }
  return {
    enabled: true,
    resolverPath,
    autoRoutes: opts.autoRoutes ?? true,
    strategy: opts.strategy,
    snapshot: opts.snapshot,
    idleTimeoutMs: opts.idleTimeoutMs,
    maxDepth: opts.maxDepth,
    timeoutMs: opts.timeoutMs,
    strictSid: opts.strictSid,
    prefetch: opts.prefetch ?? true,
  };
}

export function writeDiscoveryRuntimePlugin(options: {
  appDirectory: string;
  internalDirectory?: string;
  metaName: string;
  resolverPath?: string;
}): string {
  const dir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  const filePath = path.join(dir, 'mf-discovery-plugin.mjs');
  const mfImport = `@${options.metaName}/runtime/internal/mf/discovery`;
  const normalizedResolver = options.resolverPath?.replace(/\\/g, '/');
  const content = normalizedResolver
    ? `import * as resolver from ${JSON.stringify(normalizedResolver)};\nimport { mfDiscoveryPlugin as createDiscoveryPlugin } from ${JSON.stringify(mfImport)};\n\nexport const mfDiscoveryPlugin = (config = {}) =>\n  createDiscoveryPlugin({ ...config, resolver });\n`
    : `import { mfDiscoveryPlugin as createDiscoveryPlugin } from ${JSON.stringify(mfImport)};\n\nexport const mfDiscoveryPlugin = (config = {}) =>\n  createDiscoveryPlugin(config);\n`;

  fs.mkdirSync(dir, { recursive: true });
  if (
    !fs.existsSync(filePath) ||
    fs.readFileSync(filePath, 'utf8') !== content
  ) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
  return filePath;
}

export function writeEarlyDiscoveryAfterInit(options: {
  appDirectory: string;
  internalDirectory?: string;
  resolverPath?: string;
  routerBasename?: string | string[];
}): string {
  const dir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  const filePath = path.join(dir, 'mf-early-discovery-after-init.mjs');
  const normalizedResolver = options.resolverPath?.replace(/\\/g, '/');
  const configuredBasename = Array.isArray(options.routerBasename)
    ? options.routerBasename
    : options.routerBasename || '/';

  const resolverImport = normalizedResolver
    ? `import * as __resolver from ${JSON.stringify(normalizedResolver)};\n`
    : 'const __resolver = undefined;\n';
  const sdkImport = `import { findModuleInfoKey as __findModuleInfoKey } from '@module-federation/sdk';\n`;
  const prefetchImport = `import { prefetch } from '@module-federation/bridge-react/prefetch';\n`;

  const content = `${sdkImport}${prefetchImport}${resolverImport}
function __isUrlLike(value) {
  return (
    typeof value === 'string' &&
    (/^https?:\\/\\//i.test(value) || value.startsWith('//') || value.startsWith('/'))
  );
}

function __extractLoadFn(mod) {
  if (!mod) return undefined;
  const target = Object(mod);
  if (typeof target['load'] === 'function') return target['load'];
  const def = target['default'];
  if (typeof def === 'function') return def;
  if (def && typeof def['load'] === 'function') return def['load'];
  return undefined;
}

function __normBase(raw) {
  if (!raw || raw === '/') return '/';
  const clean = ('/' + String(raw).trim()).replace(/\\/+/g, '/').replace(/\\/+$/, '');
  return clean || '/';
}

function __addBase(pathname, basename) {
  const b = __normBase(basename);
  const p = pathname.startsWith('/') ? pathname : '/' + pathname;
  if (b === '/') return p;
  return p === '/' ? b : b + p;
}

function __selectBasename(pathname, configured) {
  if (!Array.isArray(configured)) {
    return __normBase(configured);
  }
  const p = pathname || '/';
  let best = '/';
  let bestLen = 0;
  for (const raw of configured) {
    if (typeof raw !== 'string') continue;
    const base = __normBase(raw);
    if (base === '/') continue;
    if ((p === base || p.startsWith(base + '/')) && base.length > bestLen) {
      best = base;
      bestLen = base.length;
    }
  }
  return best;
}

function __decodePath(value) {
  try {
    return String(value || '/')
      .split('/')
      .map((v) => decodeURIComponent(v).replace(/\\//g, '%2F'))
      .join('/');
  } catch {
    return String(value || '/');
  }
}

function __stripBasename(pathname, basename) {
  if (basename === '/') return pathname;
  if (!pathname.toLowerCase().startsWith(basename.toLowerCase())) return null;
  const start = basename.endsWith('/') ? basename.length - 1 : basename.length;
  const next = pathname.charAt(start);
  if (next && next !== '/') return null;
  return pathname.slice(start) || '/';
}

function __explodeOptional(path) {
  const segs = path.split('/');
  if (!segs.length) return [];
  const first = segs[0];
  const rest = segs.slice(1);
  const isOpt = first.endsWith('?');
  const req = first.replace(/\\?$/, '');
  if (!rest.length) return isOpt ? [req, ''] : [req];
  const restExp = __explodeOptional(rest.join('/'));
  const out = restExp.map((s) => (s === '' ? req : req + '/' + s));
  if (isOpt) out.push(...restExp);
  return out.map((e) => (path.startsWith('/') && e === '' ? '/' : e));
}

function __computeScore(path) {
  const segs = path.split('/');
  const score = segs.length + (segs.some((s) => s === '*') ? -2 : 0);
  return segs
    .filter((s) => s !== '*')
    .reduce(
      (acc, seg) => acc + (/^:[\\w-]+$/.test(seg) ? 3 : seg === '' ? 1 : 10),
      score,
    );
}

function __compilePath(path) {
  const params = [];
  let src =
    '^' +
    path
      .replace(/\\/*\\*?$/, '')
      .replace(/^\\/*/, '/')
      .replace(/[\\\\.*+^{}()|[\\]$]/g, '\\\\$&')
      .replace(/\\/:([\\w-]+)(\\?)?/g, (m, name, opt, idx, str) => {
        params.push({ name, opt: opt != null });
        if (opt) {
          const next = str.charAt(idx + m.length);
          return next && next !== '/' ? '/([^\\\\/]*)' : '(?:/([^\\\\/]*))?';
        }
        return '/([^\\\\/]+)';
      })
      .replace(/\\/([\\w-]+)\\?(\\/|$)/g, '(/$1)?$2');
  if (path.endsWith('*')) {
    params.push({ name: '*' });
    src += path === '*' || path === '/*' ? '(.*)$' : '(?:\\\\/(.+)|\\\\/*)$';
  } else {
    src += '\\\\/*$';
  }
  return [new RegExp(src, 'i'), params];
}

function __matchPath(relPath, pathname) {
  const [re, params] = __compilePath(relPath);
  const m = pathname.match(re);
  if (!m) return null;
  const matched = m[0];
  let base = matched.replace(/(.)\\/+$/, '$1');
  const groups = m.slice(1);
  for (let i = 0; i < params.length; i++) {
    if (params[i].name === '*') {
      const splat = groups[i] || '';
      base = matched
        .slice(0, matched.length - splat.length)
        .replace(/(.)\\/+$/, '$1');
    }
  }
  return ('/' + base).replace(/\\/\\/+/, '/').replace(/\\/\\/+/g, '/').replace(/(.)\\/+$/, '$1');
}

function __sliceRawPathnameBase(rawRelPathname, matchedPathnameBase) {
  if (!matchedPathnameBase || matchedPathnameBase === '/') return '/';
  const baseSegs = String(matchedPathnameBase)
    .replace(/^\\/+/, '')
    .replace(/\\/+$/, '')
    .split('/');
  if (!baseSegs.length || (baseSegs.length === 1 && baseSegs[0] === '')) {
    return '/';
  }
  const rawSegs = String(rawRelPathname || '/').replace(/^\\/+/, '').split('/');
  const slicedSegs = rawSegs.slice(0, baseSegs.length);
  if (slicedSegs.length === baseSegs.length && slicedSegs.every(Boolean)) {
    const candidate = '/' + slicedSegs.join('/');
    if (!/[?#\\\\]/.test(candidate)) {
      return candidate;
    }
  }
  return String(matchedPathnameBase)
    .replace(/\\?/g, '%3F')
    .replace(/#/g, '%23')
    .replace(/\\\\/g, '%5C');
}

function __matchRoute(routes, pathname, rootBasename) {
  if (!Array.isArray(routes) || !routes.length) return undefined;
  const base = __normBase(rootBasename);
  const rawRel = __stripBasename((pathname || '/').split(/[?#]/, 1)[0], base);
  if (rawRel === null) return undefined;
  const decodedRel = __decodePath(rawRel);
  const branches = [];

  routes.forEach((route, idx) => {
    if (!route || typeof route !== 'object' || typeof route.route !== 'string' || !route.route.trim()) {
      return;
    }
    const trimmed = route.route.trim();
    const routePath = (!trimmed || trimmed === '/' ? '' : trimmed.replace(/^\\/+/, '')) || '/';
    const relList = routePath.includes('?') ? __explodeOptional(routePath) : [routePath];
    for (const rel of relList) {
      const joined = ('/' + rel).replace(/\\/\\/+/g, '/');
      branches.push({ rel, score: __computeScore(joined), idx, route });
    }
  });

  branches.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.idx - b.idx));
  for (const br of branches) {
    const pb = __matchPath(br.rel, decodedRel);
    if (pb !== null) {
      if (!br.route.moduleName || !br.route.expose || !br.route.versionOrUrl) {
        return undefined;
      }
      const matchedBasename = __normBase(
        __addBase(__sliceRawPathnameBase(rawRel, pb || '/'), base),
      );
      return { route: br.route, matchedBasename };
    }
  }
  return undefined;
}

export default function earlyDiscoveryAfterInit({ instance }) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return;
  }
  const pathname = window.location.pathname || '/';
  const search = window.location.search || '';
  let basename = __selectBasename(pathname, ${JSON.stringify(configuredBasename)});

  let discoveryPromise;
  let parsed;
  const globalData = window.__MODERN_DISCOVERY_DATA__;
  if (globalData && typeof globalData === 'object') {
    parsed = globalData;
  } else {
    const hydratedEl =
      document && typeof document.getElementById === 'function'
        ? document.getElementById('__MODERN_DISCOVERY_DATA__')
        : null;
    if (hydratedEl && hydratedEl.textContent) {
      try {
        const json = JSON.parse(hydratedEl.textContent);
        if (json && typeof json === 'object') {
          parsed = json;
        }
      } catch {}
    }
  }
  if (parsed && parsed.version === 1) {
    const rootCtx = Array.isArray(parsed.contexts)
      ? parsed.contexts.find((c) => c && c.mountId === 'root')
      : undefined;
    const rootEntry = rootCtx || (parsed.mounts && parsed.mounts.root);
    if (rootEntry) {
      if (rootCtx && typeof rootCtx.basename === 'string' && rootCtx.basename.trim()) {
        basename = __normBase(rootCtx.basename);
      }
      discoveryPromise = Promise.resolve({
        routes: Array.isArray(rootEntry.routes) ? rootEntry.routes : [],
        moduleInfo: parsed.moduleInfo,
      });
    }
  }

  if (!discoveryPromise && __resolver) {
    const loadFn = __extractLoadFn(__resolver);
    if (loadFn) {
      const controller = new AbortController();
      discoveryPromise = Promise.resolve().then(() =>
        loadFn({
          consumer: null,
          pathname,
          search,
          basename,
          mountId: 'root',
          transactionId: 'early_discovery_0',
          signal: controller.signal,
          phase: 'initial',
          priority: 'high',
        }),
      );
      globalThis.__MODERN_EARLY_DISCOVERY__ = {
        pathname,
        search,
        promise: discoveryPromise,
      };
      discoveryPromise.catch(() => {
        if (
          globalThis.__MODERN_EARLY_DISCOVERY__ &&
          globalThis.__MODERN_EARLY_DISCOVERY__.promise === discoveryPromise
        ) {
          delete globalThis.__MODERN_EARLY_DISCOVERY__;
        }
      });
    }
  }

  if (!discoveryPromise) {
    return;
  }

  return discoveryPromise.then((result) => {
    if (!result || !Array.isArray(result.routes)) return;
    if (result.moduleInfo && typeof result.moduleInfo === 'object') {
      globalThis.__FEDERATION__ = globalThis.__FEDERATION__ || {};
      const prevMap = globalThis.__FEDERATION__.moduleInfo || {};
      const nextMap = { ...prevMap };
      for (const [k, nextVal] of Object.entries(result.moduleInfo)) {
        const prevVal = nextMap[k];
        if (
          prevVal &&
          typeof prevVal === 'object' &&
          nextVal &&
          typeof nextVal === 'object' &&
          (prevVal.remotesInfo || nextVal.remotesInfo) &&
          (!prevVal.remoteEntry || !nextVal.remoteEntry)
        ) {
          nextMap[k] = {
            ...prevVal,
            ...nextVal,
            remotesInfo: {
              ...(prevVal.remotesInfo || {}),
              ...(nextVal.remotesInfo || {}),
            },
          };
        } else {
          nextMap[k] = nextVal;
        }
      }
      globalThis.__FEDERATION__.moduleInfo = nextMap;
    }

    const matchResult = __matchRoute(result.routes, pathname, basename);
    if (!matchResult) return;
    const { route: matched, matchedBasename } = matchResult;

    const modName = String(matched.moduleName).trim();
    const verOrUrl = String(matched.versionOrUrl).trim();
    const cleanExpose = String(matched.expose).trim().replace(/^\\.\\//, '').replace(/^\\/+/, '');
    const exposeKey = !cleanExpose || cleanExpose === '.' ? '.' : './' + cleanExpose;
    const moduleId = exposeKey === '.' ? modName : modName + '/' + cleanExpose;

    // Register matched remote onto the shared early federation instance,
    // distinguishing URL entries from semantic versions (matching activation.ts).
    const globalModuleInfo = globalThis.__FEDERATION__ && globalThis.__FEDERATION__.moduleInfo;
    const isUrl = __isUrlLike(verOrUrl);
    const snapKey = __findModuleInfoKey(globalModuleInfo, modName, verOrUrl);
    if (typeof instance.registerRemotes === 'function') {
      if (isUrl) {
        instance.registerRemotes([
          {
            name: modName,
            alias: modName,
            entry: verOrUrl,
          },
        ]);
      } else if (snapKey) {
        instance.registerRemotes([
          {
            name: modName,
            alias: modName,
            version: verOrUrl,
          },
        ]);
      } else {
        // Version snapshot not yet present; skip early registration so the shared
        // instance is never polluted with a version string as an entry URL.
        return;
      }
    }

    const prefetchProps = {
      ...(matched.props && typeof matched.props === 'object' ? matched.props : {}),
      __modern_mf_mount_id__:
        'root::' + __normBase(matchedBasename) + '::' + modName + '::' + exposeKey,
      __modern_mf_consumer__: {
        moduleName: modName,
        expose: exposeKey,
        versionOrUrl: verOrUrl,
      },
    };

    // Unified prefetch() handles both Service Apps (streaming SSR/RSC when servicePath
    // is declared, coalescing with any early <head> bootstrap record) and CSR remotes.
    return prefetch({
      id: moduleId,
      instance,
      basename: matchedBasename,
      props: prefetchProps,
      preloadComponentResource: true,
    });
  });
}
`;

  fs.mkdirSync(dir, { recursive: true });
  if (
    !fs.existsSync(filePath) ||
    fs.readFileSync(filePath, 'utf8') !== content
  ) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
  return filePath;
}
