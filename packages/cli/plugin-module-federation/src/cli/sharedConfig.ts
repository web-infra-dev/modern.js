import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { semver, yaml } from '@modern-js/utils';
import {
  isRequiredVersion,
  type moduleFederationPlugin,
} from '@module-federation/sdk';
import { RSC_COMMON_LAYER, RSC_LAYER, SSR_LAYER } from '../constant';
import type { AutoSharedOptions } from '../types';

type AppPackageManifest = {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const NON_CONCRETE_SPEC_PREFIXES = [
  'workspace:',
  'catalog:',
  'file:',
  'link:',
  'portal:',
  'patch:',
  'npm:',
  'git+',
  'git:',
  'github:',
  'http:',
  'https:',
];

function isConcreteSemverRange(spec: string | undefined): boolean {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (
    !trimmed ||
    trimmed === '*' ||
    trimmed === 'latest' ||
    trimmed === 'next'
  ) {
    return false;
  }
  if (NON_CONCRETE_SPEC_PREFIXES.some(prefix => trimmed.startsWith(prefix))) {
    return false;
  }
  return isRequiredVersion(trimmed);
}

function extractBasePackageName(shareKey: string): string | undefined {
  if (
    !shareKey ||
    shareKey.endsWith('/') ||
    shareKey.startsWith('.') ||
    shareKey.startsWith('/') ||
    path.isAbsolute(shareKey)
  ) {
    return undefined;
  }
  if (shareKey.startsWith('@')) {
    const parts = shareKey.split('/');
    return parts.length >= 2 && parts[0] && parts[1]
      ? `${parts[0]}/${parts[1]}`
      : undefined;
  }
  return shareKey.split('/')[0] || undefined;
}

function readAppPackageManifest(
  appDirectory: string,
): AppPackageManifest | undefined {
  const pkgPath = path.join(appDirectory, 'package.json');
  try {
    if (!fs.existsSync(pkgPath)) return undefined;
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as AppPackageManifest;
  } catch {
    return undefined;
  }
}

type PnpmWorkspaceCatalogs = {
  catalog?: Record<string, unknown>;
  catalogs?: Record<string, Record<string, unknown>>;
};

function readNearestPnpmWorkspaceCatalogs(
  startDir: string,
): PnpmWorkspaceCatalogs | null {
  let current = path.resolve(startDir);
  for (;;) {
    for (const filename of ['pnpm-workspace.yaml', 'pnpm-workspace.yml']) {
      const candidate = path.join(current, filename);
      try {
        if (fs.statSync(candidate).isFile()) {
          const parsed = yaml.load(fs.readFileSync(candidate, 'utf8'));
          return parsed && typeof parsed === 'object'
            ? (parsed as PnpmWorkspaceCatalogs)
            : null;
        }
      } catch {
        // Ignore unreadable or missing workspace manifest.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function resolveCatalogVersionSpec(
  workspaceCatalogs: PnpmWorkspaceCatalogs | null,
  declaredSpec: string,
  basePkg: string,
): string | undefined {
  if (!workspaceCatalogs) return undefined;
  const catalogName = declaredSpec.slice('catalog:'.length).trim() || 'default';
  const rawEntry =
    catalogName === 'default'
      ? (workspaceCatalogs.catalog?.[basePkg] ??
        workspaceCatalogs.catalogs?.default?.[basePkg])
      : workspaceCatalogs.catalogs?.[catalogName]?.[basePkg];
  if (rawEntry === undefined || rawEntry === null) return undefined;
  const spec = String(rawEntry).trim();
  return isConcreteSemverRange(spec) ? spec : undefined;
}

function resolveInstalledPackageJson(
  req: NodeRequire,
  basePkg: string,
): string | undefined {
  try {
    return req.resolve(`${basePkg}/package.json`);
  } catch {
    try {
      const entry = req.resolve(basePkg);
      let current = path.dirname(entry);
      for (;;) {
        const candidate = path.join(current, 'package.json');
        if (fs.existsSync(candidate)) {
          const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
            name?: string;
          };
          if (parsed.name === basePkg) return candidate;
        }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    } catch {
      // Unresolvable from appDirectory.
    }
  }
  return undefined;
}

export type PackageVersionResolver = (
  basePkg: string | undefined,
) => string | undefined;

export function createPackageVersionResolver(
  appDirectory: string,
): PackageVersionResolver {
  const manifest = readAppPackageManifest(appDirectory);
  const memo = new Map<string, string | undefined>();
  let appRequire: NodeRequire | undefined;
  let workspaceCatalogs: PnpmWorkspaceCatalogs | null | undefined;

  return (basePkg: string | undefined): string | undefined => {
    if (!basePkg) return undefined;
    if (memo.has(basePkg)) return memo.get(basePkg);

    let resolved: string | undefined;
    const declared =
      manifest?.dependencies?.[basePkg] ??
      manifest?.peerDependencies?.[basePkg] ??
      manifest?.devDependencies?.[basePkg];

    if (isConcreteSemverRange(declared)) {
      resolved = declared!.trim();
    } else {
      if (
        typeof declared === 'string' &&
        declared.trim().startsWith('catalog:')
      ) {
        if (workspaceCatalogs === undefined) {
          workspaceCatalogs = readNearestPnpmWorkspaceCatalogs(appDirectory);
        }
        resolved = resolveCatalogVersionSpec(
          workspaceCatalogs,
          declared.trim(),
          basePkg,
        );
      }
      if (!resolved) {
        try {
          appRequire ??= createRequire(path.join(appDirectory, 'package.json'));
          const installedPkgPath = resolveInstalledPackageJson(
            appRequire,
            basePkg,
          );
          if (installedPkgPath) {
            const installed = JSON.parse(
              fs.readFileSync(installedPkgPath, 'utf8'),
            ) as { version?: string };
            if (
              typeof installed.version === 'string' &&
              isConcreteSemverRange(installed.version)
            ) {
              resolved = `^${installed.version.trim()}`;
            }
          }
        } catch {
          // Leave undefined if not installed.
        }
      }
    }

    memo.set(basePkg, resolved);
    return resolved;
  };
}

function backfillSharedObjectEntry(
  shareKey: string,
  value: unknown,
  resolveVersion: PackageVersionResolver,
): unknown {
  const basePkg = extractBasePackageName(shareKey);
  if (!basePkg) return value;

  if (typeof value === 'string') {
    if (isRequiredVersion(value)) return value;
    const targetPkg = extractBasePackageName(value) ?? basePkg;
    const requiredVersion = resolveVersion(targetPkg);
    return requiredVersion ? { import: value, requiredVersion } : value;
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const cfg = value as Record<string, any>;
    if (
      cfg.requiredVersion !== undefined ||
      cfg.version === false ||
      cfg.import === false
    ) {
      return cfg;
    }
    const importPkg =
      typeof cfg.import === 'string'
        ? extractBasePackageName(cfg.import)
        : undefined;
    const targetPkg = importPkg || cfg.packageName || basePkg;
    const requiredVersion = resolveVersion(targetPkg);
    return requiredVersion ? { ...cfg, requiredVersion } : cfg;
  }

  return value;
}

export function resolveSharedRequiredVersions(
  shared: moduleFederationPlugin.Shared | undefined,
  appDirectory: string | undefined,
  existingResolver?: PackageVersionResolver,
): moduleFederationPlugin.Shared | undefined {
  if (!shared || !appDirectory) return shared;
  const resolveVersion =
    existingResolver ?? createPackageVersionResolver(appDirectory);

  if (Array.isArray(shared)) {
    return shared.map(item => {
      if (typeof item === 'string') {
        const basePkg = extractBasePackageName(item);
        const requiredVersion = basePkg ? resolveVersion(basePkg) : undefined;
        return requiredVersion ? { [item]: { requiredVersion } } : item;
      }
      if (item && typeof item === 'object') {
        const nextObj: Record<string, any> = {};
        for (const [k, v] of Object.entries(item)) {
          nextObj[k] = backfillSharedObjectEntry(k, v, resolveVersion);
        }
        return nextObj;
      }
      return item;
    }) as moduleFederationPlugin.Shared;
  }

  if (typeof shared === 'object') {
    const next: Record<string, any> = {};
    for (const [k, v] of Object.entries(shared)) {
      next[k] = backfillSharedObjectEntry(k, v, resolveVersion);
    }
    return next as moduleFederationPlugin.Shared;
  }

  return shared;
}

function shouldEnableAutoSharedReact(
  autoShared: boolean | AutoSharedOptions | undefined,
): boolean {
  if (!autoShared) return false;
  if (autoShared === true) return true;
  return autoShared.react !== false;
}

function mergeAutoSingletonValue(key: string, existing: unknown): unknown {
  if (existing === undefined) return { singleton: true };
  if (typeof existing === 'string') {
    return existing !== key && isRequiredVersion(existing)
      ? { singleton: true, requiredVersion: existing }
      : { import: existing, singleton: true };
  }
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return { singleton: true, ...existing };
  }
  return existing;
}

function hasReactDomClientInstalled(appDirectory: string | undefined): boolean {
  if (!appDirectory) return true;
  const pkgPath = path.join(appDirectory, 'package.json');
  if (!fs.existsSync(pkgPath)) return true;
  try {
    const req = createRequire(pkgPath);
    const reactPkgPath = resolveInstalledPackageJson(req, 'react-dom');
    if (!reactPkgPath) return true;
    const parsed = JSON.parse(fs.readFileSync(reactPkgPath, 'utf8')) as {
      version?: string;
      exports?: Record<string, unknown>;
    };
    if (parsed.exports && './client' in parsed.exports) return true;
    if (typeof parsed.version === 'string') {
      const major = Number.parseInt(parsed.version.replace(/^[^\d]*/, ''), 10);
      if (Number.isFinite(major) && major < 18) return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function applyAutoShared(
  shared: moduleFederationPlugin.Shared | undefined,
  autoShared: boolean | AutoSharedOptions | undefined,
  appDirectory: string | undefined,
  existingResolver?: PackageVersionResolver,
): moduleFederationPlugin.Shared | undefined {
  if (!shouldEnableAutoSharedReact(autoShared)) {
    return shared;
  }

  const includeClient = hasReactDomClientInstalled(appDirectory);

  if (Array.isArray(shared)) {
    const hasReactDomPrefix = shared.some(item =>
      typeof item === 'string'
        ? item === 'react-dom/'
        : Boolean(
            item &&
            typeof item === 'object' &&
            Object.prototype.hasOwnProperty.call(item, 'react-dom/'),
          ),
    );
    const targetKeys =
      hasReactDomPrefix || !includeClient
        ? ['react', 'react-dom']
        : ['react', 'react-dom', 'react-dom/client'];
    const seen = new Set<string>();
    const nextArray = shared.map(item => {
      if (typeof item === 'string' && targetKeys.includes(item)) {
        seen.add(item);
        return { [item]: { singleton: true } };
      }
      if (item && typeof item === 'object') {
        let touched = false;
        const copy: Record<string, any> = {};
        for (const [k, v] of Object.entries(item)) {
          if (targetKeys.includes(k)) {
            seen.add(k);
            touched = true;
            copy[k] = mergeAutoSingletonValue(k, v);
          } else {
            copy[k] = v;
          }
        }
        return touched ? copy : item;
      }
      return item;
    });
    for (const key of targetKeys) {
      if (!seen.has(key)) {
        nextArray.push({ [key]: { singleton: true } });
      }
    }
    return appDirectory
      ? resolveSharedRequiredVersions(
          nextArray as moduleFederationPlugin.Shared,
          appDirectory,
          existingResolver,
        )
      : (nextArray as moduleFederationPlugin.Shared);
  }

  const record: Record<string, any> = shared ? { ...shared } : {};
  const hasReactDomPrefix = Object.prototype.hasOwnProperty.call(
    record,
    'react-dom/',
  );
  const targetKeys =
    hasReactDomPrefix || !includeClient
      ? ['react', 'react-dom']
      : ['react', 'react-dom', 'react-dom/client'];

  for (const key of targetKeys) {
    record[key] = mergeAutoSingletonValue(key, record[key]);
  }

  return appDirectory
    ? resolveSharedRequiredVersions(record, appDirectory, existingResolver)
    : record;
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
  defaultRange?: string,
): Record<string, any> | string | boolean {
  const fallback = {
    singleton: false,
    ...(defaultRange ? { requiredVersion: defaultRange } : {}),
  };
  if (typeof source === 'boolean') return source;
  if (typeof source === 'string') {
    return isRequiredVersion(source) ? source : fallback;
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const cfg = source as Record<string, any>;
    const paired: Record<string, any> = {};
    for (const key of PAIRED_REACT_POLICY_KEYS) {
      if (cfg[key] !== undefined) paired[key] = cfg[key];
    }
    if (paired.requiredVersion === undefined && defaultRange) {
      paired.requiredVersion = defaultRange;
    }
    return paired;
  }
  return fallback;
}

function ensurePairedReactShared(
  shared: Record<string, any>,
  reactRange?: string,
  reactDomRange?: string,
): Record<string, any> {
  const hasReact = Object.prototype.hasOwnProperty.call(shared, 'react');
  const hasReactDom = Object.prototype.hasOwnProperty.call(shared, 'react-dom');

  if (!hasReact && !hasReactDom) {
    shared.react = {
      singleton: false,
      ...(reactRange ? { requiredVersion: reactRange } : {}),
    };
    shared['react-dom'] = {
      singleton: false,
      ...(reactDomRange ? { requiredVersion: reactDomRange } : {}),
    };
  } else if (hasReact && !hasReactDom) {
    shared['react-dom'] = clonePairedReactPolicy(shared.react, reactDomRange);
  } else if (!hasReact && hasReactDom) {
    shared.react = clonePairedReactPolicy(shared['react-dom'], reactRange);
  }
  return shared;
}

const FORBIDDEN_RSC_SHARED_LAYERS = new Set<string>([
  RSC_LAYER,
  RSC_COMMON_LAYER,
]);

export function supportsRspackSharedIssuerLayer(
  rspackVersion?: string,
): boolean {
  if (!rspackVersion) return false;
  const parsed = semver.parse(rspackVersion);
  if (!parsed) return false;
  if (parsed.major !== 2) return parsed.major > 2;
  if (parsed.minor !== 4) return parsed.minor > 4;
  if (parsed.patch > 0 || parsed.prerelease.length === 0) return true;
  const [tag] = parsed.prerelease;
  return typeof tag === 'string' && /^(?:beta|rc|canary)(?:$|[.-])/i.test(tag);
}

export function collectCustomExposeLayers(
  exposes: moduleFederationPlugin.Exposes | undefined,
): string[] {
  if (!exposes) return [];
  const layers = new Set<string>();
  const recordLayer = (value: unknown) => {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as { layer?: unknown }).layer === 'string'
    ) {
      const layer = (value as { layer: string }).layer.trim();
      if (
        layer &&
        layer !== SSR_LAYER &&
        !FORBIDDEN_RSC_SHARED_LAYERS.has(layer)
      ) {
        layers.add(layer);
      }
    }
  };
  if (Array.isArray(exposes)) {
    for (const item of exposes) {
      if (item && typeof item === 'object') {
        for (const value of Object.values(item)) {
          recordLayer(value);
        }
      }
    }
  } else if (typeof exposes === 'object') {
    for (const value of Object.values(exposes)) {
      recordLayer(value);
    }
  }
  return Array.from(layers);
}

export interface ResolvedPackageEntry {
  entryPath: string;
  version?: string;
}

export type PackageEntryResolver = (
  pkgName: string,
) => ResolvedPackageEntry | undefined;

function pickNonRscExportTarget(exp: unknown): string | undefined {
  if (typeof exp === 'string') return exp;
  if (!exp || typeof exp !== 'object' || Array.isArray(exp)) {
    return undefined;
  }
  const record = exp as Record<string, unknown>;
  for (const key of ['default', 'node', 'require', 'import']) {
    if (key in record) {
      const target = pickNonRscExportTarget(record[key]);
      if (target) return target;
    }
  }
  return undefined;
}

function isReactServerEntryPath(filePath: string): boolean {
  return /(?:^|[./\\-])react-server(?:[./\\-]|$)/i.test(
    path.basename(filePath),
  );
}

export function createNonRscPackageEntryResolver(
  appDirectory: string,
): PackageEntryResolver {
  const memo = new Map<string, ResolvedPackageEntry | undefined>();
  let appRequire: NodeRequire | undefined;

  return (pkgName: string): ResolvedPackageEntry | undefined => {
    if (!appDirectory) return undefined;
    if (memo.has(pkgName)) return memo.get(pkgName);

    let resolved: ResolvedPackageEntry | undefined;
    try {
      appRequire ??= createRequire(path.join(appDirectory, 'package.json'));
      const pkgJsonPath = resolveInstalledPackageJson(appRequire, pkgName);
      if (pkgJsonPath) {
        const pkgDir = path.dirname(pkgJsonPath);
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          version?: string;
          main?: string;
          exports?: unknown;
        };
        const version =
          typeof pkgJson.version === 'string' && pkgJson.version.trim()
            ? pkgJson.version.trim()
            : undefined;
        let exportTarget: string | undefined;
        if (typeof pkgJson.exports === 'string') {
          exportTarget = pkgJson.exports;
        } else if (
          pkgJson.exports &&
          typeof pkgJson.exports === 'object' &&
          !Array.isArray(pkgJson.exports)
        ) {
          const exportsObj = pkgJson.exports as Record<string, unknown>;
          exportTarget =
            '.' in exportsObj
              ? pickNonRscExportTarget(exportsObj['.'])
              : pickNonRscExportTarget(exportsObj);
        }
        const entryRel =
          exportTarget ??
          (typeof pkgJson.main === 'string' && pkgJson.main.trim()
            ? pkgJson.main.trim()
            : 'index.js');
        const candidate = path.resolve(pkgDir, entryRel);
        if (
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isFile() &&
          !isReactServerEntryPath(candidate)
        ) {
          resolved = { entryPath: candidate, version };
        }
      }
      if (!resolved) {
        const direct = appRequire.resolve(pkgName);
        if (
          fs.existsSync(direct) &&
          fs.statSync(direct).isFile() &&
          !isReactServerEntryPath(direct)
        ) {
          resolved = { entryPath: direct };
        }
      }
    } catch {
      // Unresolvable from appDirectory (e.g. synthetic test fixture without node_modules).
    }

    memo.set(pkgName, resolved);
    return resolved;
  };
}

export function sanitizeRscSharedConfig(
  shared: moduleFederationPlugin.Shared | undefined,
  options: {
    appDirectory: string;
    reactSharing: 'client' | 'paired-client' | 'local' | 'ssr' | 'worker-ssr';
    extraIssuerLayers?: string[];
    resolveVersion?: PackageVersionResolver;
    resolveEntry?: PackageEntryResolver;
  },
): moduleFederationPlugin.Shared | undefined {
  const { reactSharing } = options;
  const resolvePkgVersion =
    options.resolveVersion ??
    createPackageVersionResolver(options.appDirectory);
  const resolvePkgEntry =
    options.resolveEntry ??
    createNonRscPackageEntryResolver(options.appDirectory);
  const extraLayers = (options.extraIssuerLayers ?? []).filter(
    (layer, index, list) =>
      Boolean(layer) &&
      layer !== SSR_LAYER &&
      !FORBIDDEN_RSC_SHARED_LAYERS.has(layer) &&
      list.indexOf(layer) === index,
  );

  const sanitize = (
    pkg: string,
    value: string | moduleFederationPlugin.SharedConfig,
  ): Array<string | moduleFederationPlugin.SharedConfig> | undefined => {
    if (
      pkg === 'react-server-dom-rspack' ||
      pkg.startsWith('react-server-dom-rspack/') ||
      pkg === 'react/jsx-runtime' ||
      pkg === 'react/jsx-dev-runtime'
    ) {
      return undefined;
    }
    if (reactSharing === 'client' || reactSharing === 'paired-client') {
      return [value];
    }
    if (pkg.startsWith('react/') || pkg.startsWith('react-dom/')) {
      return undefined;
    }

    const objValue =
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value
        : undefined;
    const targetPkg =
      pkg === 'react' || pkg === 'react-dom'
        ? pkg
        : objValue?.request === 'react' || objValue?.request === 'react-dom'
          ? objValue.request
          : objValue?.import === 'react' || objValue?.import === 'react-dom'
            ? objValue.import
            : undefined;
    if (!targetPkg) return [value];

    // Older compilers without issuerLayer support keep React local on the server.
    if (reactSharing === 'local') return undefined;

    const normalized: moduleFederationPlugin.SharedConfig =
      typeof value === 'string'
        ? value === pkg
          ? {}
          : isRequiredVersion(value)
            ? { requiredVersion: value }
            : { import: value }
        : { ...value };

    // Standalone Edge Workers have no host shareScope provider; consumer-only
    // `import: false` would throw RUNTIME-006 at runtime. Node SSR preserves it.
    if (normalized.import === false && reactSharing === 'worker-ssr') {
      return undefined;
    }
    if (
      (normalized.issuerLayer !== undefined &&
        FORBIDDEN_RSC_SHARED_LAYERS.has(normalized.issuerLayer)) ||
      (normalized.layer !== undefined &&
        FORBIDDEN_RSC_SHARED_LAYERS.has(normalized.layer))
    ) {
      return undefined;
    }

    // Pin bare React/ReactDOM imports to their non-`react-server` physical entry
    // and exact version so Rspack's ProvideSharedPlugin puts them in
    // `resolved_provide_map` instead of `match_provides` (which ignores
    // `issuerLayer` and would otherwise register `react.react-server.js` into
    // `shareScope.default` when the RSC layer imports `react`).
    let baseEntry: moduleFederationPlugin.SharedConfig = normalized;
    if (
      normalized.import !== false &&
      (normalized.import === undefined || normalized.import === targetPkg)
    ) {
      const resolved = resolvePkgEntry(targetPkg);
      if (resolved) {
        baseEntry = {
          ...normalized,
          import: resolved.entryPath,
          ...(normalized.version === undefined && resolved.version
            ? { version: resolved.version }
            : {}),
          ...(normalized.shareKey === undefined ? { shareKey: pkg } : {}),
          ...(normalized.packageName === undefined
            ? { packageName: targetPkg }
            : {}),
        };
      }
    }

    if (normalized.issuerLayer !== undefined) {
      return [{ ...baseEntry, issuerLayer: normalized.issuerLayer }];
    }
    if (normalized.layer !== undefined) {
      return [{ ...baseEntry, issuerLayer: normalized.layer }];
    }
    const targetLayers =
      extraLayers.length > 0 ? [SSR_LAYER, ...extraLayers] : [SSR_LAYER];
    return targetLayers.map(issuerLayer => ({ ...baseEntry, issuerLayer }));
  };

  const filterObject = (entries: moduleFederationPlugin.SharedObject) => {
    const primary: moduleFederationPlugin.SharedObject = {};
    const overflow: moduleFederationPlugin.SharedObject[] = [];
    for (const [pkg, value] of Object.entries(entries)) {
      const sanitized = sanitize(pkg, value);
      if (!sanitized || sanitized.length === 0) continue;
      primary[pkg] = sanitized[0];
      for (let i = 1; i < sanitized.length; i++) {
        overflow.push({ [pkg]: sanitized[i] });
      }
    }
    return { primary, overflow };
  };

  let filtered: moduleFederationPlugin.Shared | undefined;
  if (Array.isArray(shared)) {
    filtered = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        const entries = sanitize(item, item);
        if (entries) {
          for (const entry of entries) {
            filtered.push(
              typeof entry === 'string' ? entry : { [item]: entry },
            );
          }
        }
      } else if (item && typeof item === 'object') {
        const { primary, overflow } = filterObject(item);
        if (Object.keys(primary).length) filtered.push(primary);
        for (const extra of overflow) {
          filtered.push(extra);
        }
      }
    }
  } else if (shared) {
    const { primary, overflow } = filterObject(shared);
    if (overflow.length > 0) {
      const list: moduleFederationPlugin.SharedObject[] = [];
      if (Object.keys(primary).length) list.push(primary);
      list.push(...overflow);
      filtered = list;
    } else {
      filtered = primary;
    }
  }

  if (reactSharing === 'paired-client') {
    const merged: moduleFederationPlugin.SharedObject = {};
    for (const item of Array.isArray(filtered) ? filtered : [filtered]) {
      if (typeof item === 'string') merged[item] = {};
      else if (item) Object.assign(merged, item);
    }
    const reactRange =
      resolvePkgVersion('react') ?? resolvePkgVersion('react-dom');
    const reactDomRange = resolvePkgVersion('react-dom') ?? reactRange;
    filtered = ensurePairedReactShared(merged, reactRange, reactDomRange);
  }
  return resolveSharedRequiredVersions(
    filtered,
    options.appDirectory,
    resolvePkgVersion,
  );
}
