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

function normalizeHttpPrefix(
  raw: string | undefined,
  assetOrigin: string | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'auto') return undefined;
  try {
    const resolved =
      /^[a-z][a-z\d+.-]*:/i.test(trimmed) || !assetOrigin
        ? trimmed
        : resolveServiceAssetPrefix(trimmed, assetOrigin);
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

function collectRegionPrefixes(
  region: unknown,
  assetOrigin: string | undefined,
  bundleDir: string,
  ssrRelativeSuffix: string | undefined,
  add: (prefix: string | undefined) => void,
  seen = new Set<unknown>(),
) {
  if (!region || typeof region !== 'object' || seen.has(region)) return;
  seen.add(region);

  const handleString = (value: string, key?: string) => {
    const base = normalizeHttpPrefix(value, assetOrigin);
    if (!base) return;
    if (key === 'ssrPublicPath') {
      add(base);
      add(appendBundleDir(base, bundleDir));
      return;
    }
    if (
      (bundleDir && base.endsWith(`/${bundleDir}/`)) ||
      (ssrRelativeSuffix && base.endsWith(`/${ssrRelativeSuffix}`))
    ) {
      add(base);
    }
    add(appendBundleDir(base, bundleDir));
    if (ssrRelativeSuffix) {
      const resolved = new URL(ssrRelativeSuffix, base);
      add(`${resolved.origin}${ensureTrailingSlash(resolved.pathname)}`);
    }
  };

  if (Array.isArray(region)) {
    for (const item of region) {
      if (typeof item === 'string') handleString(item);
      else if (item && typeof item === 'object') {
        collectRegionPrefixes(
          item,
          assetOrigin,
          bundleDir,
          ssrRelativeSuffix,
          add,
          seen,
        );
      }
    }
    return;
  }

  for (const [key, value] of Object.entries(region)) {
    if (typeof value === 'string') handleString(value, key);
    else if (value && typeof value === 'object') {
      collectRegionPrefixes(
        value,
        assetOrigin,
        bundleDir,
        ssrRelativeSuffix,
        add,
        seen,
      );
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

  const ssrBase = normalizeHttpPrefix(
    'ssrPublicPath' in meta && typeof meta.ssrPublicPath === 'string'
      ? meta.ssrPublicPath
      : undefined,
    assetOrigin,
  );
  const pubBase = normalizeHttpPrefix(
    'publicPath' in meta && typeof meta.publicPath === 'string'
      ? meta.publicPath
      : undefined,
    assetOrigin,
  );
  const serviceBase = normalizeHttpPrefix(meta.serviceBaseUrl, assetOrigin);

  let ssrRelativeSuffix: string | undefined;
  if (ssrBase && pubBase && ssrBase.startsWith(pubBase)) {
    const suffix = ssrBase.slice(pubBase.length);
    if (suffix) ssrRelativeSuffix = suffix;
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
      assetOrigin,
      bundleDir,
      ssrRelativeSuffix,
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
