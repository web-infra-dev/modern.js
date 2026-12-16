import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  helpers,
  type ModuleFederation,
  type ModuleFederationRuntimePlugin,
} from '@module-federation/enhanced/runtime';
import { loadScriptNode, type Manifest } from '@module-federation/sdk';
import { resolveServiceAssetPrefix } from './edgeService';

const DEFAULT_SERVER_BUNDLE_DIR = 'bundles';
const CDN_PREFIX_PLACEHOLDER = '__CDN_PREFIX__';
const BARE_HOSTNAME_FIRST_SEGMENT_RE =
  /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,})(?::\d+)?$/i;
const LOCAL_HOST_PREFIX_RE =
  /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:\/|$)/i;

export interface LocalBundleResolverOptions {
  distDirectory: string;
  serverBundleDir?: string;
  manifest: Manifest;
  manifestUrl?: string;
}

export interface LocalBundleResolver {
  readonly bundlesRoot: string;
  readonly prefixes: readonly string[];
  resolve(url: string): Promise<string | undefined>;
}

function ensureTrailingSlash(pathname: string): string {
  return pathname.endsWith('/') ? pathname : `${pathname}/`;
}

function isBareHostnamePrefix(value: string): boolean {
  if (!value || value.startsWith('/') || value.startsWith('.')) return false;
  if (/^https?:\/\//i.test(value)) return false;
  const slashIndex = value.indexOf('/');
  const firstSegment = slashIndex === -1 ? value : value.slice(0, slashIndex);
  return BARE_HOSTNAME_FIRST_SEGMENT_RE.test(firstSegment);
}

function normalizeHttpPrefix(
  raw: string | undefined,
  assetOrigin: string | undefined,
  allowBareHostname = false,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'auto') return undefined;
  try {
    let resolved: string;
    if (/^https?:\/\//i.test(trimmed)) {
      resolved = trimmed;
    } else if (trimmed.startsWith('//')) {
      resolved = assetOrigin
        ? resolveServiceAssetPrefix(trimmed, assetOrigin)
        : `https:${trimmed}`;
    } else if (allowBareHostname && isBareHostnamePrefix(trimmed)) {
      const defaultScheme = LOCAL_HOST_PREFIX_RE.test(trimmed)
        ? 'http://'
        : 'https://';
      resolved = `${defaultScheme}${trimmed}`;
    } else if (/^[a-z][a-z\d+.-]*:/i.test(trimmed)) {
      return undefined;
    } else if (assetOrigin) {
      resolved = resolveServiceAssetPrefix(trimmed, assetOrigin);
    } else {
      return undefined;
    }
    const parsed = new URL(resolved);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return `${parsed.origin}${ensureTrailingSlash(parsed.pathname)}`;
  } catch {
    return undefined;
  }
}

function appendBundleDir(base: string, bundleDir: string): string {
  if (!bundleDir || bundleDir === '.') return base;
  if (base.endsWith(`/${bundleDir}/`)) return base;
  const resolved = new URL(`${bundleDir}/`, base);
  return `${resolved.origin}${ensureTrailingSlash(resolved.pathname)}`;
}

function normalizeServerBundleDir(raw?: string): string {
  const normalized = (raw ?? DEFAULT_SERVER_BUNDLE_DIR)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.') return '';
  const segments = normalized.split('/');
  if (
    segments.some(
      segment => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    throw new Error(
      `Invalid serverBundleDir '${raw}'. Must stay within distDirectory.`,
    );
  }
  return normalized;
}

interface RegionPrefixContext {
  assetOrigin: string | undefined;
  bundleDir: string;
  ssrRelativeSuffix: string | undefined;
  publicPathPathname: string | undefined;
  placeholderTemplates: ReadonlyArray<{
    template: string;
    isSsrPath: boolean;
  }>;
}

function collectRegionPrefixes(
  region: unknown,
  ctx: RegionPrefixContext,
  add: (prefix: string | undefined) => void,
  seen = new Set<unknown>(),
) {
  if (!region || typeof region !== 'object' || seen.has(region)) return;
  seen.add(region);

  const registerBase = (base: string, key?: string) => {
    if (key === 'ssrPublicPath') {
      add(base);
      add(appendBundleDir(base, ctx.bundleDir));
      return;
    }
    if (
      (ctx.bundleDir && base.endsWith(`/${ctx.bundleDir}/`)) ||
      (ctx.ssrRelativeSuffix && base.endsWith(`/${ctx.ssrRelativeSuffix}`))
    ) {
      add(base);
    }
    add(appendBundleDir(base, ctx.bundleDir));
    if (ctx.ssrRelativeSuffix) {
      const resolved = new URL(ctx.ssrRelativeSuffix, base);
      add(`${resolved.origin}${ensureTrailingSlash(resolved.pathname)}`);
    }
    if (ctx.publicPathPathname && ctx.publicPathPathname !== '/') {
      const parsedBase = new URL(base);
      if (parsedBase.pathname === '/') {
        const withPublicPath = `${parsedBase.origin}${ensureTrailingSlash(ctx.publicPathPathname)}`;
        add(appendBundleDir(withPublicPath, ctx.bundleDir));
        if (ctx.ssrRelativeSuffix) {
          const resolved = new URL(ctx.ssrRelativeSuffix, withPublicPath);
          add(`${resolved.origin}${ensureTrailingSlash(resolved.pathname)}`);
        }
      }
    }
  };

  const handleString = (value: string, key?: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    const base = normalizeHttpPrefix(trimmed, ctx.assetOrigin, true);
    if (base) {
      registerBase(base, key);
      if (trimmed.startsWith('//')) {
        const httpsBase = normalizeHttpPrefix(`https:${trimmed}`, undefined);
        if (httpsBase && httpsBase !== base) {
          registerBase(httpsBase, key);
        }
      }
    }
    if (ctx.placeholderTemplates.length > 0) {
      const hostReplacement = trimmed
        .replace(/^https?:\/\//i, '')
        .replace(/^\/\//, '')
        .replace(/\/+$/, '');
      if (hostReplacement && isBareHostnamePrefix(hostReplacement)) {
        for (const { template, isSsrPath } of ctx.placeholderTemplates) {
          const expanded = template.replaceAll(
            CDN_PREFIX_PLACEHOLDER,
            hostReplacement,
          );
          const expandedBase = normalizeHttpPrefix(
            expanded,
            ctx.assetOrigin,
            true,
          );
          if (expandedBase) {
            registerBase(expandedBase, isSsrPath ? 'ssrPublicPath' : key);
          }
          if (expanded.trim().startsWith('//')) {
            const httpsExpanded = normalizeHttpPrefix(
              `https:${expanded.trim()}`,
              undefined,
            );
            if (httpsExpanded && httpsExpanded !== expandedBase) {
              registerBase(httpsExpanded, isSsrPath ? 'ssrPublicPath' : key);
            }
          }
        }
      }
    }
  };

  if (Array.isArray(region)) {
    for (const item of region) {
      if (typeof item === 'string') handleString(item);
      else if (item && typeof item === 'object') {
        collectRegionPrefixes(item, ctx, add, seen);
      }
    }
    return;
  }

  for (const [key, value] of Object.entries(region)) {
    if (typeof value === 'string') handleString(value, key);
    else if (value && typeof value === 'object') {
      collectRegionPrefixes(value, ctx, add, seen);
    }
  }
}

/**
 * Create a strictly scoped URL -> local `distDirectory/<serverBundleDir>` resolver
 * for a single Service Producer's own SSR bundle artifacts.
 */
export function createLocalBundleResolver(
  options: LocalBundleResolverOptions,
): LocalBundleResolver {
  const distRoot = path.resolve(options.distDirectory);
  const bundleDir = normalizeServerBundleDir(options.serverBundleDir);
  const bundlesRoot = bundleDir ? path.resolve(distRoot, bundleDir) : distRoot;
  const distRootPrefix = distRoot.endsWith(path.sep)
    ? distRoot
    : `${distRoot}${path.sep}`;
  if (bundlesRoot !== distRoot && !bundlesRoot.startsWith(distRootPrefix)) {
    throw new Error(
      `Server bundle directory '${bundlesRoot}' must stay inside distDirectory '${distRoot}'.`,
    );
  }
  const bundlesRootPrefix = bundlesRoot.endsWith(path.sep)
    ? bundlesRoot
    : `${bundlesRoot}${path.sep}`;

  const meta = options.manifest.metaData as Manifest['metaData'] & {
    region?: unknown;
  };
  let assetOrigin: string | undefined;
  for (const candidate of [meta.serviceBaseUrl, options.manifestUrl]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        assetOrigin = `${parsed.origin}/`;
        break;
      }
    } catch {
      // Ignore malformed candidate origin.
    }
  }

  const prefixSet = new Set<string>();
  const addPrefix = (prefix: string | undefined) => {
    if (prefix) prefixSet.add(prefix);
  };

  const rawSsrPublicPath =
    'ssrPublicPath' in meta && typeof meta.ssrPublicPath === 'string'
      ? meta.ssrPublicPath
      : undefined;
  const rawPublicPath =
    'publicPath' in meta && typeof meta.publicPath === 'string'
      ? meta.publicPath
      : undefined;

  const ssrBase =
    rawSsrPublicPath && !rawSsrPublicPath.includes(CDN_PREFIX_PLACEHOLDER)
      ? normalizeHttpPrefix(rawSsrPublicPath, assetOrigin)
      : undefined;
  const pubBase =
    rawPublicPath && !rawPublicPath.includes(CDN_PREFIX_PLACEHOLDER)
      ? normalizeHttpPrefix(rawPublicPath, assetOrigin)
      : undefined;
  const serviceBase = normalizeHttpPrefix(meta.serviceBaseUrl, assetOrigin);

  let ssrRelativeSuffix: string | undefined;
  if (ssrBase && pubBase && ssrBase.startsWith(pubBase)) {
    const suffix = ssrBase.slice(pubBase.length);
    if (suffix) ssrRelativeSuffix = suffix;
  }
  const publicPathPathname = pubBase ? new URL(pubBase).pathname : undefined;
  const placeholderTemplates: Array<{ template: string; isSsrPath: boolean }> =
    [];
  if (rawPublicPath?.includes(CDN_PREFIX_PLACEHOLDER)) {
    placeholderTemplates.push({ template: rawPublicPath, isSsrPath: false });
  }
  if (rawSsrPublicPath?.includes(CDN_PREFIX_PLACEHOLDER)) {
    placeholderTemplates.push({ template: rawSsrPublicPath, isSsrPath: true });
  }

  if (ssrBase) {
    addPrefix(ssrBase);
    addPrefix(appendBundleDir(ssrBase, bundleDir));
  }

  if (pubBase) {
    addPrefix(appendBundleDir(pubBase, bundleDir));
    const ssrEntryPath = meta.ssrRemoteEntry?.path;
    if (
      !ssrBase &&
      meta.ssrRemoteEntry &&
      (!ssrEntryPath || ssrEntryPath === '.' || ssrEntryPath === './')
    ) {
      addPrefix(pubBase);
    }
  }

  if (serviceBase) {
    const serviceOriginBase = `${new URL(serviceBase).origin}/`;
    addPrefix(appendBundleDir(serviceBase, bundleDir));
    addPrefix(appendBundleDir(serviceOriginBase, bundleDir));
    if (ssrRelativeSuffix) {
      const fromService = new URL(ssrRelativeSuffix, serviceBase);
      addPrefix(
        `${fromService.origin}${ensureTrailingSlash(fromService.pathname)}`,
      );
      const fromOrigin = new URL(ssrRelativeSuffix, serviceOriginBase);
      addPrefix(
        `${fromOrigin.origin}${ensureTrailingSlash(fromOrigin.pathname)}`,
      );
    }
  }

  if (meta.region !== undefined) {
    collectRegionPrefixes(
      meta.region,
      {
        assetOrigin,
        bundleDir,
        ssrRelativeSuffix,
        publicPathPathname,
        placeholderTemplates,
      },
      addPrefix,
    );
  }

  // Match the most specific prefix first (e.g. `.../app/bundles/` before `.../app/`).
  const prefixes = [...prefixSet].sort((a, b) => b.length - a.length);

  return {
    bundlesRoot,
    prefixes,
    async resolve(rawUrl: string): Promise<string | undefined> {
      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return undefined;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return undefined;
      }
      const normalizedUrl = `${parsed.origin}${parsed.pathname}`;
      for (const prefix of prefixes) {
        if (!normalizedUrl.startsWith(prefix)) continue;
        const rawRel = normalizedUrl.slice(prefix.length);
        if (!rawRel || rawRel.endsWith('/')) continue;
        let decodedRel: string;
        try {
          decodedRel = decodeURIComponent(rawRel);
        } catch {
          return undefined;
        }
        if (
          !decodedRel ||
          decodedRel.includes('\0') ||
          decodedRel.includes('\\')
        ) {
          return undefined;
        }
        const segments = decodedRel.split('/');
        if (
          segments.some(
            segment => segment === '' || segment === '.' || segment === '..',
          )
        ) {
          return undefined;
        }
        const absPath = path.resolve(bundlesRoot, ...segments);
        if (!absPath.startsWith(bundlesRootPrefix)) {
          return undefined;
        }
        const fileStat = await stat(absPath).catch(() => undefined);
        if (!fileStat?.isFile()) continue;
        const [realRoot, realFile] = await Promise.all([
          realpath(bundlesRoot),
          realpath(absPath),
        ]).catch(() => [undefined, undefined] as const);
        if (!realRoot || !realFile) continue;
        const realRootPrefix = realRoot.endsWith(path.sep)
          ? realRoot
          : `${realRoot}${path.sep}`;
        if (!realFile.startsWith(realRootPrefix)) {
          return undefined;
        }
        return realFile;
      }
      return undefined;
    },
  };
}

function contentTypeForFile(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    return 'application/javascript; charset=utf-8';
  }
  return 'application/octet-stream';
}

async function executeLocalCommonJSEntry(
  localFile: string,
  globalName?: string,
): Promise<unknown> {
  const code = await readFile(localFile, 'utf8');
  const exportsObj: Record<string, unknown> = {};
  const moduleObj: { exports: unknown } = { exports: exportsObj };
  const script = new vm.Script(
    `(function(exports, module, require, __dirname, __filename) {${code}\n})`,
    {
      filename: localFile,
      importModuleDynamically:
        vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER ??
        (((specifier: string) => import(specifier)) as any),
    },
  );
  const localRequire = createRequire(localFile);
  const evaluator = script.runInThisContext();
  evaluator(
    exportsObj,
    moduleObj,
    localRequire,
    path.dirname(localFile),
    localFile,
  );
  const rawExports = moduleObj.exports || exportsObj;
  let entryExports =
    globalName &&
    rawExports &&
    typeof rawExports === 'object' &&
    globalName in rawExports
      ? (rawExports as Record<string, unknown>)[globalName]
      : rawExports;
  if (
    globalName &&
    (!entryExports ||
      (typeof entryExports === 'object' &&
        typeof (entryExports as Record<string, unknown>).get !== 'function' &&
        Object.keys(entryExports).length === 0)) &&
    (globalThis as Record<string, unknown>)[globalName]
  ) {
    entryExports = (globalThis as Record<string, unknown>)[globalName];
  }
  return entryExports;
}

const dynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string,
) => Promise<Record<string, unknown>>;

export interface LocalBundleScriptLoaderHook {
  lifecycle: ModuleFederation['loaderHook']['lifecycle'];
  fetch: ModuleFederation['loaderHook']['lifecycle']['fetch'];
  createScriptHook: (
    url: string,
    attrs?: Record<string, unknown>,
  ) => { url?: string } | undefined;
}

/**
 * Bridge `@module-federation/runtime-core`'s `PluginSystem` (`origin.loaderHook`)
 * to the `{ fetch, lifecycle, createScriptHook }` shape expected by
 * `@module-federation/sdk`'s `createScriptNode` (`if (loaderHook?.fetch)` ->
 * `loaderHook.lifecycle.fetch.emit(...)`).
 */
export function createLocalBundleLoaderHook(
  loaderHook: ModuleFederation['loaderHook'],
  remoteInfo: {
    name: string;
    entry: string;
    entryGlobalName?: string;
    buildVersion?: string;
  },
): LocalBundleScriptLoaderHook {
  return {
    lifecycle: loaderHook.lifecycle,
    fetch: loaderHook.lifecycle.fetch,
    createScriptHook: (url: string, attrs: Record<string, unknown> = {}) => {
      const res = loaderHook.lifecycle.createScript.emit({
        url,
        attrs,
        remoteInfo,
      } as any);
      if (res && typeof res === 'object' && 'url' in res) {
        return res as { url?: string };
      }
      return undefined;
    },
  };
}

async function executeLocalEsmEntry(
  localFile: string,
  globalName?: string,
): Promise<unknown> {
  const fileUrl = pathToFileURL(localFile);
  if (process.env.NODE_ENV !== 'production') {
    const fileStat = await stat(localFile).catch(() => undefined);
    if (fileStat) {
      fileUrl.searchParams.set('t', String(fileStat.mtimeMs));
    }
  }
  const mod = await dynamicImport(fileUrl.href);
  if (typeof mod.get === 'function' || typeof mod.init === 'function') {
    return mod;
  }
  if (
    globalName &&
    globalName in mod &&
    mod[globalName] &&
    typeof mod[globalName] === 'object'
  ) {
    return mod[globalName];
  }
  if (mod.default && typeof mod.default === 'object') {
    return mod.default;
  }
  return mod;
}

/**
 * Runtime plugin scoped strictly to a single Service Producer's `deployment()` runtime.
 * Loads ONLY this producer's own `ssrRemoteEntry` and server chunks from local `dist/bundles`
 * without mutating `globalThis.fetch`, polluting browser `publicPath`, or intercepting nested remotes.
 */
export function createLocalBundlesRuntimePlugin(
  options: LocalBundleResolverOptions & { name: string },
): ModuleFederationRuntimePlugin {
  const { name } = options;
  const resolver = createLocalBundleResolver(options);

  const fetchFromLocalDisk = async (
    url: string,
    remoteInfo?: { name?: string },
  ): Promise<Response | undefined> => {
    if (remoteInfo?.name && remoteInfo.name !== name) {
      return undefined;
    }
    const localFile = await resolver.resolve(url);
    if (!localFile) return undefined;
    const content = await readFile(localFile);
    return new Response(content, {
      status: 200,
      headers: {
        'content-type': contentTypeForFile(localFile),
      },
    });
  };

  const embeddedFetchPlugin: ModuleFederationRuntimePlugin = {
    name: `modern-service-local-bundles-fetch:${name}`,
    async fetch(url, _init, remoteInfo) {
      return (await fetchFromLocalDisk(url, remoteInfo)) as any;
    },
  };

  const attachedProviders = new WeakSet<ModuleFederation>();
  const attachToProducerInstance = (remoteInfo: {
    name: string;
    entry: string;
    entryGlobalName?: string;
    buildVersion?: string;
  }) => {
    if (remoteInfo.name !== name) return;
    const instances =
      (
        globalThis as {
          __FEDERATION__?: { __INSTANCES__?: ModuleFederation[] };
        }
      ).__FEDERATION__?.__INSTANCES__ || [];
    const provider =
      helpers.global.getRemoteFederationInstance(
        remoteInfo as any,
        instances,
      ) || instances.find(instance => instance.name === name);
    if (provider && !attachedProviders.has(provider)) {
      attachedProviders.add(provider);
      provider.registerPlugins([embeddedFetchPlugin]);
    }
  };

  return {
    name: 'modern-service-local-bundles',
    async loadEntry({ remoteInfo, origin }) {
      if (remoteInfo.name !== name) return;
      const localFile = await resolver.resolve(remoteInfo.entry);
      if (!localFile) return;
      if (remoteInfo.type === 'esm' || remoteInfo.type === 'module') {
        if (
          typeof (vm as { SourceTextModule?: unknown }).SourceTextModule ===
          'function'
        ) {
          return (await loadScriptNode(remoteInfo.entry, {
            attrs: {
              name: remoteInfo.name,
              globalName: remoteInfo.entryGlobalName,
              type: remoteInfo.type,
              buildVersion: remoteInfo.buildVersion,
            },
            loaderHook: createLocalBundleLoaderHook(
              origin.loaderHook,
              remoteInfo,
            ) as any,
          })) as any;
        }
        return (await executeLocalEsmEntry(
          localFile,
          remoteInfo.entryGlobalName,
        )) as any;
      }
      return (await executeLocalCommonJSEntry(
        localFile,
        remoteInfo.entryGlobalName,
      )) as any;
    },
    async fetch(url, _init, remoteInfo) {
      return (await fetchFromLocalDisk(url, remoteInfo)) as any;
    },
    afterLoadEntry({ remoteInfo }) {
      attachToProducerInstance(remoteInfo);
    },
    afterInitRemote({ remoteInfo }) {
      attachToProducerInstance(remoteInfo);
    },
    beforeGetExpose({ moduleInfo }) {
      attachToProducerInstance(moduleInfo);
    },
    onLoad(args) {
      if (args.options?.remoteInfo) {
        attachToProducerInstance(args.options.remoteInfo);
      }
      return args;
    },
  };
}
