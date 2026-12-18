import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { yaml } from '@modern-js/utils';
import {
  isRequiredVersion,
  type moduleFederationPlugin,
} from '@module-federation/sdk';
import { SSR_LAYER } from '../constant';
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
      if (typeof declared === 'string' && declared.trim().startsWith('catalog:')) {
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

export function sanitizeRscSharedConfig(
  shared: moduleFederationPlugin.Shared | undefined,
  options: {
    appDirectory: string;
    reactSharing: 'client' | 'paired-client' | 'local' | 'ssr';
    resolveVersion?: PackageVersionResolver;
  },
): moduleFederationPlugin.Shared | undefined {
  const { reactSharing } = options;
  const resolvePkgVersion =
    options.resolveVersion ?? createPackageVersionResolver(options.appDirectory);
  const sanitize = (
    pkg: string,
    value: string | moduleFederationPlugin.SharedConfig,
  ) => {
    if (
      pkg === 'react-server-dom-rspack' ||
      pkg.startsWith('react-server-dom-rspack/') ||
      pkg === 'react/jsx-runtime' ||
      pkg === 'react/jsx-dev-runtime'
    ) {
      return undefined;
    }
    if (reactSharing === 'client' || reactSharing === 'paired-client') {
      return value;
    }
    if (pkg.startsWith('react/') || pkg.startsWith('react-dom/')) {
      return undefined;
    }
    if (pkg !== 'react' && pkg !== 'react-dom') return value;

    // A provider layer alone still lets RSC consume the regular React export.
    if (reactSharing === 'local') return undefined;
    if (typeof value === 'string') {
      return isRequiredVersion(value)
        ? { requiredVersion: value, issuerLayer: SSR_LAYER }
        : { import: value, issuerLayer: SSR_LAYER };
    }
    if (
      value.import === false ||
      (value.issuerLayer !== undefined && value.issuerLayer !== SSR_LAYER) ||
      (value.layer !== undefined && value.layer !== SSR_LAYER)
    ) {
      return undefined;
    }
    return { ...value, issuerLayer: SSR_LAYER };
  };

  const filter = (entries: moduleFederationPlugin.SharedObject) => {
    const result: moduleFederationPlugin.SharedObject = {};
    for (const [pkg, value] of Object.entries(entries)) {
      const entry = sanitize(pkg, value);
      if (entry !== undefined) result[pkg] = entry;
    }
    return result;
  };

  let filtered: moduleFederationPlugin.Shared | undefined;
  if (Array.isArray(shared)) {
    filtered = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        const entry = sanitize(item, item);
        if (entry !== undefined) {
          filtered.push(typeof entry === 'string' ? entry : { [item]: entry });
        }
      } else {
        const entries = filter(item);
        if (Object.keys(entries).length) filtered.push(entries);
      }
    }
  } else if (shared) {
    filtered = filter(shared);
  }

  if (reactSharing === 'paired-client') {
    const merged: moduleFederationPlugin.SharedObject = {};
    for (const item of Array.isArray(filtered) ? filtered : [filtered]) {
      if (typeof item === 'string') merged[item] = {};
      else Object.assign(merged, item);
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
