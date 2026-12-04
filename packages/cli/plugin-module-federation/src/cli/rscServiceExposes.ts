import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Rspack } from '@rsbuild/core';
import {
  isRequiredVersion,
  type moduleFederationPlugin,
} from '@module-federation/sdk';
import { resolveSharedRequiredVersions } from './sharedConfig';

export const RSC_ASSET_PREFIX_SYMBOL = Symbol.for(
  'modern-js.mf.rsc.asset-prefix',
);

type ExposeObjectEntry = {
  import: string | string[];
  name?: string;
  isService?: boolean;
  [key: string]: unknown;
};

type RawExposeValue =
  | string
  | string[]
  | {
      import: string | string[];
      name?: string;
      [key: string]: unknown;
    };

type NormalizedExpose = {
  key: string;
  request: string;
  preloadRequests: string[];
  rawValue: RawExposeValue;
  name?: string;
  explicitIsService?: boolean;
};

function cloneRawExposeValue(raw: RawExposeValue): RawExposeValue {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return [...raw];
  return {
    ...raw,
    import: Array.isArray(raw.import) ? [...raw.import] : raw.import,
  };
}

function normalizeExposes(
  exposes: moduleFederationPlugin.Exposes | undefined,
): NormalizedExpose[] {
  if (!exposes) return [];
  const entries: NormalizedExpose[] = [];
  const add = (key: string, value: unknown) => {
    if (typeof value === 'string') {
      entries.push({
        key,
        request: value,
        preloadRequests: [],
        rawValue: value,
      });
      return;
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((v): v is string => typeof v === 'string')
    ) {
      entries.push({
        key,
        request: value[value.length - 1],
        preloadRequests: value.slice(0, -1),
        rawValue: [...value],
      });
      return;
    }
    if (value && typeof value === 'object' && 'import' in value) {
      const obj = value as ExposeObjectEntry;
      const imports =
        typeof obj.import === 'string'
          ? [obj.import]
          : Array.isArray(obj.import) &&
              obj.import.length > 0 &&
              obj.import.every((v): v is string => typeof v === 'string')
            ? obj.import
            : undefined;
      if (imports) {
        const { isService, ...rest } = obj;
        entries.push({
          key,
          request: imports[imports.length - 1],
          preloadRequests: imports.slice(0, -1),
          rawValue: {
            ...rest,
            import: Array.isArray(obj.import) ? [...imports] : imports[0],
          },
          name: obj.name,
          explicitIsService:
            typeof isService === 'boolean' ? isService : undefined,
        });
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

function splitResourceQueryAndHash(request: string): {
  filePart: string;
  suffix: string;
} {
  const queryIndex = request.indexOf('?');
  // Leading `#` is a Node/TypeScript package.json `#imports` subpath specifier, not a fragment.
  const hashSearchStart = request.startsWith('#') ? 1 : 0;
  const hashIndex = request.indexOf('#', hashSearchStart);
  const splitIndex =
    queryIndex >= 0 && hashIndex >= 0
      ? Math.min(queryIndex, hashIndex)
      : queryIndex >= 0
        ? queryIndex
        : hashIndex;
  if (splitIndex < 0) {
    return { filePart: request, suffix: '' };
  }
  return {
    filePart: request.slice(0, splitIndex),
    suffix: request.slice(splitIndex),
  };
}

function isRelativeOrAbsolutePathRequest(filePart: string): boolean {
  return (
    filePart.startsWith('./') ||
    filePart.startsWith('../') ||
    filePart === '.' ||
    filePart === '..' ||
    filePart.startsWith('/') ||
    path.isAbsolute(filePart)
  );
}

function resolveExposeFilePath(
  appDirectory: string,
  request: string,
): string | undefined {
  const { filePart } = splitResourceQueryAndHash(request);
  if (!isRelativeOrAbsolutePathRequest(filePart)) {
    return undefined;
  }
  const resolved = path.isAbsolute(filePart)
    ? filePart
    : path.resolve(appDirectory, filePart);
  return resolved.replaceAll('\\', '/');
}

function resolveExposeImportSpecifier(
  appDirectory: string,
  request: string,
): string {
  const { filePart, suffix } = splitResourceQueryAndHash(request);
  if (!isRelativeOrAbsolutePathRequest(filePart)) {
    // Keep bare package / alias specifiers (e.g. 'core-js/stable', '@/init') untouched.
    return request;
  }
  const resolved = path.isAbsolute(filePart)
    ? filePart
    : path.resolve(appDirectory, filePart);
  return `${resolved.replaceAll('\\', '/')}${suffix}`;
}

function readSourceIfExists(resolvedBase: string): string | undefined {
  const candidates = [
    resolvedBase,
    ...['.tsx', '.ts', '.jsx', '.js', '.mjs', '.mts'].map(
      ext => `${resolvedBase}${ext}`,
    ),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // Ignore missing candidates.
    }
  }
  return undefined;
}

function hasRealManualRscServerImport(sourceText: string | undefined): boolean {
  const pkg = '@module-federation/bridge-react/rsc-server';
  if (!sourceText || !sourceText.includes(pkg)) {
    return false;
  }
  const withoutComments = sourceText
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  if (!withoutComments.includes(pkg)) {
    return false;
  }
  return (
    /\b(?:import|export)\b[\s\S]*?['"]@module-federation\/bridge-react\/rsc-server['"]/.test(
      withoutComments,
    ) ||
    /\b(?:import|require)\s*\(\s*['"]@module-federation\/bridge-react\/rsc-server['"]\s*\)/.test(
      withoutComments,
    )
  );
}

function writeIfChanged(filePath: string, content: string): void {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8')
    : undefined;
  if (existing !== content) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

function createSlug(exposeKey: string): string {
  const cleaned = exposeKey
    .replace(/^\.\/?/, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  const hash = createHash('sha256').update(exposeKey).digest('hex').slice(0, 8);
  return `${cleaned || 'root'}-${hash}`;
}

function detectInstalledReactRange(appDirectory: string): string | undefined {
  try {
    const reactPkgPath = require.resolve('react/package.json', {
      paths: [appDirectory],
    });
    const pkg = JSON.parse(fs.readFileSync(reactPkgPath, 'utf8')) as {
      version?: string;
    };
    const major = pkg.version?.split('.')[0];
    if (major && /^\d+$/.test(major)) {
      return `^${major}.0.0`;
    }
  } catch {
    // Ignore when react cannot be resolved from appDirectory.
  }
  return undefined;
}

function isExcludedRscSharedKey(
  pkg: string,
  isServerOrWorker = false,
): boolean {
  if (
    pkg === 'react-server-dom-rspack' ||
    pkg.startsWith('react-server-dom-rspack/') ||
    pkg === 'react/jsx-runtime' ||
    pkg === 'react/jsx-dev-runtime'
  ) {
    return true;
  }
  // On RSC server/worker builds, Layers.rsc (`react-server` condition) and
  // Layers.ssr (`default` condition) MUST load separate React builds. Sharing
  // `react`/`react-dom` in server MF shareScope collapses the two layers into
  // one non-react-server React instance and breaks RSC rendering.
  if (
    isServerOrWorker &&
    (pkg === 'react' ||
      pkg.startsWith('react/') ||
      pkg === 'react-dom' ||
      pkg.startsWith('react-dom/'))
  ) {
    return true;
  }
  return false;
}

/**
 * Enforce RSC Module Federation dependency boundaries:
 * 1. Exclude `react-server-dom-rspack` (and subpaths) from MF `shared` so the
 *    client flight decoder stays bound to the Producer container's `__webpack_require__.p`
 *    and `__webpack_chunk_load__`.
 * 2. On server/worker RSC compilations, exclude `react`/`react-dom` from MF `shared`
 *    so `Layers.rsc` (`react-server` condition) stays isolated from `Layers.ssr`.
 * 3. Keep `react` and `react-dom` paired in `shared` on client containers so compatible
 *    Hosts share a single React instance while incompatible Hosts cleanly fall back to
 *    the Producer's own React inside the isolated Bridge sub-root.
 */
export function sanitizeRscSharedConfig(
  shared: moduleFederationPlugin.Shared | undefined,
  options: {
    appDirectory: string;
    ensureReactPair?: boolean;
    isServerOrWorker?: boolean;
  },
): moduleFederationPlugin.Shared | undefined {
  const reactRange = detectInstalledReactRange(options.appDirectory);
  const isServerOrWorker = Boolean(options.isServerOrWorker);

  if (Array.isArray(shared)) {
    const filtered: Array<string | Record<string, any>> = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        if (!isExcludedRscSharedKey(item, isServerOrWorker))
          filtered.push(item);
      } else if (item && typeof item === 'object') {
        const nextObj: Record<string, any> = {};
        for (const [k, v] of Object.entries(item)) {
          if (!isExcludedRscSharedKey(k, isServerOrWorker)) nextObj[k] = v;
        }
        if (Object.keys(nextObj).length) filtered.push(nextObj);
      }
    }
    if (!options.ensureReactPair || isServerOrWorker) {
      return isServerOrWorker
        ? (filtered as moduleFederationPlugin.Shared)
        : resolveSharedRequiredVersions(
            filtered as moduleFederationPlugin.Shared,
            options.appDirectory,
          );
    }
    const merged: Record<string, any> = {};
    for (const item of filtered) {
      if (typeof item === 'string') {
        merged[item] = {};
      } else {
        Object.assign(merged, item);
      }
    }
    return resolveSharedRequiredVersions(
      ensurePairedReactShared(merged, reactRange),
      options.appDirectory,
    );
  }

  const next: Record<string, any> = {};
  if (shared && typeof shared === 'object') {
    for (const [pkg, cfg] of Object.entries(shared)) {
      if (isExcludedRscSharedKey(pkg, isServerOrWorker)) continue;
      next[pkg] = cfg;
    }
  }

  if (!options.ensureReactPair || isServerOrWorker) {
    if (!shared) return undefined;
    return isServerOrWorker
      ? next
      : resolveSharedRequiredVersions(next, options.appDirectory);
  }

  return resolveSharedRequiredVersions(
    ensurePairedReactShared(next, reactRange),
    options.appDirectory,
  );
}

const PAIRED_REACT_POLICY_KEYS = [
  'singleton',
  'strictVersion',
  'eager',
  'shareScope',
  'requiredVersion',
  'issuerLayer',
  'layer',
  'allowNodeModulesSuffixMatch',
  'treeShaking',
] as const;

function clonePairedReactPolicy(
  source: unknown,
  reactRange?: string,
): Record<string, any> | string | boolean {
  const fallback = {
    singleton: false,
    ...(reactRange ? { requiredVersion: reactRange } : {}),
  };
  if (typeof source === 'boolean') return source;
  if (typeof source === 'string') {
    return isRequiredVersion(source) ? source : fallback;
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const cfg = source as Record<string, any>;
    const paired: Record<string, any> = {};
    for (const key of PAIRED_REACT_POLICY_KEYS) {
      if (cfg[key] !== undefined) {
        paired[key] = cfg[key];
      }
    }
    if (paired.requiredVersion === undefined && reactRange) {
      paired.requiredVersion = reactRange;
    }
    return paired;
  }
  return fallback;
}

function ensurePairedReactShared(
  shared: Record<string, any>,
  reactRange?: string,
): Record<string, any> {
  const defaultEntry = {
    singleton: false,
    ...(reactRange ? { requiredVersion: reactRange } : {}),
  };
  const hasReact = Object.prototype.hasOwnProperty.call(shared, 'react');
  const hasReactDom = Object.prototype.hasOwnProperty.call(shared, 'react-dom');

  if (!hasReact && !hasReactDom) {
    shared.react = { ...defaultEntry };
    shared['react-dom'] = { ...defaultEntry };
  } else if (hasReact && !hasReactDom) {
    shared['react-dom'] = clonePairedReactPolicy(shared.react, reactRange);
  } else if (!hasReact && hasReactDom) {
    shared.react = clonePairedReactPolicy(shared['react-dom'], reactRange);
  }
  return shared;
}

export interface PrepareRscServiceExposesOptions {
  exposes: moduleFederationPlugin.Exposes | undefined;
  appDirectory: string;
  internalDirectory?: string;
  /** MF container name (`csrConfig.name`) used to prefer container-scoped entry CSS files. */
  containerName?: string;
  /** Whether serviceProvider or Edge Worker SSR is enabled (auto-opts RSC exposes in unless `isService: false`). */
  defaultIsService: boolean;
  /** Build-time Producer absolute asset prefix (optional fallback when runtime prefix is absent). */
  buildAssetPrefix?: string;
}

export interface PreparedRscServiceExposes {
  rscExposeKeys: string[];
  csrExposes: Record<string, RawExposeValue>;
  ssrExposes: Record<string, RawExposeValue>;
  /** Static `Layers.ssr` anchor file referencing every generated server expose wrapper so Node MF container entries populate Rspack's React Client Manifest. */
  serverAnchorPath: string;
  /** Re-ensure generated wrapper files exist on disk (e.g. after app-tools empties internalDirectory). */
  ensureFiles: () => void;
}

/**
 * Generate compile-time dual-sided entries for RSC Service exposes:
 * - Server / Edge Worker (`ssrExposes`): `Layers.ssr` Bridge RSC server wrapper
 *   importing a `'use server-entry'` `Layers.rsc` module so Rspack ServerPlugin
 *   discovers all `"use client"` references and syncs them to ClientPlugin.
 * - Client (`csrExposes`): lightweight zero-server-code RSC Bridge client shell
 *   ensuring 0 bytes of Server Component source enter the browser bundle.
 */
export function prepareRscServiceExposes(
  options: PrepareRscServiceExposesOptions,
): PreparedRscServiceExposes | undefined {
  const entries = normalizeExposes(options.exposes);
  if (!entries.length) return undefined;

  const targetDir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  const rscExposeKeys: string[] = [];
  const serverWrapperSlugs: string[] = [];
  const csrExposes: Record<string, RawExposeValue> = {};
  const ssrExposes: Record<string, RawExposeValue> = {};
  const pendingFiles: Array<{ filePath: string; content: string }> = [];

  for (const entry of entries) {
    const isDataExpose = entry.key.endsWith('.data');
    const resolvedFilePath = resolveExposeFilePath(
      options.appDirectory,
      entry.request,
    );
    const resolvedImportSpec = resolveExposeImportSpecifier(
      options.appDirectory,
      entry.request,
    );
    const resolvedTypeSpec =
      resolvedFilePath ?? splitResourceQueryAndHash(entry.request).filePart;
    const sourceText = resolvedFilePath
      ? readSourceIfExists(resolvedFilePath)
      : undefined;
    const alreadyManualRscServer = hasRealManualRscServerImport(sourceText);
    const shouldWrapAsRscService =
      !isDataExpose &&
      !alreadyManualRscServer &&
      entry.explicitIsService !== false &&
      (entry.explicitIsService === true || options.defaultIsService);

    if (!shouldWrapAsRscService) {
      csrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      ssrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      continue;
    }

    fs.mkdirSync(targetDir, { recursive: true });
    const slug = createSlug(entry.key);
    const rscEntryFile = path.join(targetDir, `mf-rsc-entry-${slug}.tsx`);
    const serverWrapperFile = path.join(targetDir, `mf-rsc-server-${slug}.ts`);
    const clientWrapperFile = path.join(targetDir, `mf-rsc-client-${slug}.ts`);

    const preloadImports = entry.preloadRequests
      .map(
        req =>
          `import ${JSON.stringify(resolveExposeImportSpecifier(options.appDirectory, req))};\n`,
      )
      .join('');
    const rscEntrySource = `'use server-entry';
${preloadImports}import React from 'react';
import { renderRsc } from '@modern-js/render/rsc';
import TargetExport from ${JSON.stringify(resolvedImportSpec)};

function isRenderableComponent(value: unknown): value is React.ComponentType<any> {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && '$$typeof' in value)
  );
}

export function renderRscExpose(
  props: Record<string, unknown>,
  options: {
    moduleLoading?: { prefix: string; crossOrigin?: string | null };
    identifierPrefix?: string;
    signal?: AbortSignal;
    onError?: (error: unknown) => void;
  },
) {
  const candidate = isRenderableComponent(TargetExport)
    ? TargetExport
    : (TargetExport as { default?: unknown })?.default;
  if (!isRenderableComponent(candidate)) {
    throw new Error(
      ${JSON.stringify(`RSC Service expose '${entry.key}' must export a default React Server Component.`)},
    );
  }
  return renderRsc({
    element: React.createElement(candidate, props),
    ...options,
  });
}
`;

    const buildPrefix = options.buildAssetPrefix || '';
    const containerName = options.containerName || '';
    const serverWrapperSource = `import { renderToReadableStream } from 'react-dom/server.edge';
import { createFromReadableStream } from 'react-server-dom-rspack/client.edge';
import { createBridgeRscServerComponent as createBridgeComponent } from '@module-federation/bridge-react/rsc-server';
import { renderRscExpose } from ${JSON.stringify(`./mf-rsc-entry-${slug}`)};

declare const __rspack_rsc_manifest__:
  | {
      moduleLoading?: { prefix?: string; crossOrigin?: string | null };
      entryCssFiles?: Record<string, string[]>;
    }
  | undefined;

const ASSET_PREFIX_SYMBOL = Symbol.for('modern-js.mf.rsc.asset-prefix');
const BUILD_ASSET_PREFIX = ${JSON.stringify(buildPrefix)};
const CONTAINER_NAME = ${JSON.stringify(containerName)};

function normalizePrefix(prefix: string): string {
  return prefix.endsWith('/') ? prefix : \`\${prefix}/\`;
}

function resolveAssetPrefix(info: unknown): string | undefined {
  const runtimePrefix =
    info && typeof info === 'object'
      ? (info as Record<symbol, unknown>)[ASSET_PREFIX_SYMBOL]
      : undefined;
  if (typeof runtimePrefix === 'string' && runtimePrefix) {
    return normalizePrefix(runtimePrefix);
  }
  if (BUILD_ASSET_PREFIX) {
    return normalizePrefix(BUILD_ASSET_PREFIX);
  }
  return undefined;
}

function resolveModuleLoading(info: unknown) {
  const manifest =
    typeof __rspack_rsc_manifest__ !== 'undefined'
      ? __rspack_rsc_manifest__
      : undefined;
  const base = manifest?.moduleLoading;
  const prefix = resolveAssetPrefix(info);
  if (!prefix) {
    return base?.prefix ? { ...base, prefix: base.prefix } : undefined;
  }
  return {
    ...(base || {}),
    prefix,
  };
}

function resolveEntryCssFiles(info: unknown): string[] {
  const manifest =
    typeof __rspack_rsc_manifest__ !== 'undefined'
      ? __rspack_rsc_manifest__
      : undefined;
  const entryCss = manifest?.entryCssFiles;
  if (!entryCss) return [];
  const scopedCss =
    CONTAINER_NAME && Array.isArray(entryCss[CONTAINER_NAME])
      ? entryCss[CONTAINER_NAME]
      : undefined;
  const rawFiles =
    scopedCss && scopedCss.length > 0
      ? scopedCss
      : Object.values(entryCss).flat();
  const files = [...new Set(rawFiles)];
  const prefix = resolveAssetPrefix(info);
  if (!prefix) return files;
  return files.map(file =>
    /^[a-z][a-z\\d+.-]*:/i.test(file)
      ? file
      : new URL(file.replace(/^\\/+/, ''), prefix).href,
  );
}

export default createBridgeComponent({
  isService: true,
  renderRscStream(info) {
    return renderRscExpose(info.props, {
      moduleLoading: resolveModuleLoading(info),
      identifierPrefix: info.identifierPrefix,
      signal: info.signal,
    });
  },
  decodeRscStream(stream) {
    return createFromReadableStream(stream);
  },
  async renderHtmlStream(element, info) {
    const abortController = new AbortController();
    const onAbort = () => abortController.abort(info.signal.reason);
    info.signal.addEventListener('abort', onAbort, { once: true });
    if (info.signal.aborted) onAbort();
    const stream = await renderToReadableStream(element, {
      identifierPrefix: info.identifierPrefix,
      nonce: info.nonce,
      signal: abortController.signal,
    });
    return {
      stream,
      abort() {
        info.signal.removeEventListener('abort', onAbort);
        abortController.abort();
      },
    };
  },
  stylesheets: info => resolveEntryCssFiles(info),
});
`;

    const clientWrapperSource = `import type * as React from 'react';
import type * as TargetModule from ${JSON.stringify(resolvedTypeSpec)};
import { createRoot, hydrateRoot } from 'react-dom/client';
// @ts-ignore react-server-dom-rspack does not ship standalone declaration files
import { createFromReadableStream } from 'react-server-dom-rspack/client.browser';
import { createBridgeRscClientComponent as createBridgeComponent } from '@module-federation/bridge-react/rsc-client';

type TargetExport = typeof TargetModule extends { default: infer D }
  ? D
  : unknown;
type TargetProps = TargetExport extends React.ComponentType<infer P>
  ? P extends object
    ? P
    : Record<string, unknown>
  : TargetExport extends (props: infer P) => any
    ? P extends object
      ? P
      : Record<string, unknown>
    : Record<string, unknown>;

export default createBridgeComponent<TargetProps>({
  isService: true,
  decodeRscStream: (stream: ReadableStream<Uint8Array>) =>
    createFromReadableStream(stream),
  hydrateRoot: (container, children, options) =>
    hydrateRoot(container as Element, children, options),
  createRoot: (container, options) =>
    createRoot(container as Element, options),
});
`;

    pendingFiles.push(
      { filePath: rscEntryFile, content: rscEntrySource },
      { filePath: serverWrapperFile, content: serverWrapperSource },
      { filePath: clientWrapperFile, content: clientWrapperSource },
    );

    rscExposeKeys.push(entry.key);
    serverWrapperSlugs.push(slug);
    csrExposes[entry.key] = entry.name
      ? { import: clientWrapperFile, name: entry.name }
      : clientWrapperFile;
    ssrExposes[entry.key] = entry.name
      ? { import: serverWrapperFile, name: entry.name }
      : serverWrapperFile;
  }

  if (!rscExposeKeys.length) return undefined;
  const serverAnchorPath = path.join(targetDir, 'mf-rsc-server-anchor.ts');
  const serverAnchorSource = `${serverWrapperSlugs
    .map(slug => `import './mf-rsc-server-${slug}';`)
    .join('\n')}\nexport {};\n`;
  pendingFiles.push({
    filePath: serverAnchorPath,
    content: serverAnchorSource,
  });
  const ensureFiles = () => {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const file of pendingFiles) {
      writeIfChanged(file.filePath, file.content);
    }
  };
  ensureFiles();
  return {
    rscExposeKeys,
    csrExposes,
    ssrExposes,
    serverAnchorPath,
    ensureFiles,
  };
}

/**
 * Ensures the Producer's client MF container runtime emits async chunk loading
 * runtime globals (`__webpack_require__.e`, `__webpack_require__.u`, `__webpack_require__.p`)
 * required by `react-server-dom-rspack/client.browser` even though the generated
 * client RSC shell has no static `import()` calls.
 */
export class RscContainerRuntimePlugin {
  constructor(private readonly containerName: string) {}

  apply(compiler: Rspack.Compiler) {
    const { RuntimeGlobals } = compiler.webpack;
    compiler.hooks.thisCompilation.tap(
      'ModernRscContainerRuntimePlugin',
      compilation => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          'ModernRscContainerRuntimePlugin',
          (chunk, set) => {
            if (chunk.name === this.containerName) {
              set.add(RuntimeGlobals.ensureChunkHandlers);
              set.add(RuntimeGlobals.getChunkScriptFilename);
              set.add(RuntimeGlobals.publicPath);
            }
          },
        );
      },
    );
  }
}

/**
 * On RSC server/worker hosts, `react` and `react-dom` are excluded from server MF `shared`
 * so `Layers.rsc` (`react-server`) stays isolated from `Layers.ssr`. Requesting
 * `RuntimeGlobals.initializeSharing` guarantees Rspack still emits `initializeSharingData`
 * so the MF runtime initializes its `remotes` and `runtimePlugins` (e.g. Service App SSR)
 * even when no server shared modules remain and remotes are loaded dynamically via `id`.
 */
export class RscServerRuntimeInitPlugin {
  constructor(private readonly uniqueName: string) {}

  apply(compiler: Rspack.Compiler) {
    const { RuntimeGlobals, RuntimeModule } = compiler.webpack;
    const uniqueName = this.uniqueName;
    class EnsureInitializeSharingDataRuntimeModule extends RuntimeModule {
      constructor() {
        super('mf-rsc-ensure-sharing-data', RuntimeModule.STAGE_NORMAL);
      }
      override generate() {
        return [
          `${RuntimeGlobals.shareScopeMap} = ${RuntimeGlobals.shareScopeMap} || {};`,
          `${RuntimeGlobals.require}.initializeSharingData = ${RuntimeGlobals.require}.initializeSharingData || { scopeToSharingDataMapping: {}, uniqueName: ${JSON.stringify(uniqueName)} };`,
          `${RuntimeGlobals.initializeSharing} = ${RuntimeGlobals.initializeSharing} || function() { return Promise.resolve(); };`,
        ].join('\n');
      }
    }
    compiler.hooks.thisCompilation.tap(
      'ModernRscServerRuntimeInitPlugin',
      compilation => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          'ModernRscServerRuntimeInitPlugin',
          (chunk, set) => {
            set.add(RuntimeGlobals.shareScopeMap);
            set.add(RuntimeGlobals.initializeSharing);
            compilation.addRuntimeModule(
              chunk,
              new EnsureInitializeSharingDataRuntimeModule(),
            );
          },
        );
      },
    );
  }
}
