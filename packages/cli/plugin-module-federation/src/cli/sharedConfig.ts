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

export function shouldEnableAutoSharedReact(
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

export const SERVER_ONLY_SHARED_LAYERS = new Set<string>([
  SSR_LAYER,
  RSC_LAYER,
  RSC_COMMON_LAYER,
]);

function isServerOnlySharedEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const cfg = value as moduleFederationPlugin.SharedConfig;
  const issuerLayer =
    typeof cfg.issuerLayer === 'string' ? cfg.issuerLayer.trim() : '';
  const layer = typeof cfg.layer === 'string' ? cfg.layer.trim() : '';
  return (
    (Boolean(issuerLayer) && SERVER_ONLY_SHARED_LAYERS.has(issuerLayer)) ||
    (Boolean(layer) && SERVER_ONLY_SHARED_LAYERS.has(layer))
  );
}

export function stripServerOnlySharedLayers(
  shared: moduleFederationPlugin.Shared | undefined,
): moduleFederationPlugin.Shared | undefined {
  if (!shared) return shared;
  if (Array.isArray(shared)) {
    const result: Array<string | moduleFederationPlugin.SharedObject> = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        result.push(item);
      } else if (item && typeof item === 'object') {
        const nextObj: moduleFederationPlugin.SharedObject = {};
        for (const [pkg, value] of Object.entries(item)) {
          if (!isServerOnlySharedEntry(value)) {
            nextObj[pkg] = value;
          }
        }
        if (Object.keys(nextObj).length > 0) {
          result.push(nextObj);
        }
      }
    }
    return result as moduleFederationPlugin.Shared;
  }
  if (typeof shared === 'object') {
    const next: moduleFederationPlugin.SharedObject = {};
    for (const [pkg, value] of Object.entries(shared)) {
      if (!isServerOnlySharedEntry(value)) {
        next[pkg] = value;
      }
    }
    return next;
  }
  return shared;
}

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

function forEachExposeEntry(
  exposes: moduleFederationPlugin.Exposes | undefined,
  visit: (key: string, value: unknown) => void,
): void {
  if (!exposes) return;
  if (Array.isArray(exposes)) {
    for (const item of exposes) {
      if (typeof item === 'string') {
        visit(item, item);
      } else if (item && typeof item === 'object') {
        for (const [key, value] of Object.entries(item)) {
          visit(key, value);
        }
      }
    }
  } else if (typeof exposes === 'object') {
    for (const [key, value] of Object.entries(exposes)) {
      visit(key, value);
    }
  }
}

function getTraditionalSsrExposeInfo(
  key: string,
  value: unknown,
  defaultIsService: boolean,
): { isTraditional: boolean; customLayer?: string } {
  if (key.endsWith('.data')) return { isTraditional: false };
  const obj =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as { isService?: unknown; layer?: unknown })
      : undefined;
  const explicitIsService =
    typeof obj?.isService === 'boolean' ? obj.isService : undefined;
  const eligibleForRscService =
    explicitIsService !== false &&
    (explicitIsService === true || defaultIsService);
  if (eligibleForRscService) return { isTraditional: false };

  const layer = typeof obj?.layer === 'string' ? obj.layer.trim() : '';
  if (layer && FORBIDDEN_RSC_SHARED_LAYERS.has(layer)) {
    return { isTraditional: false };
  }
  return {
    isTraditional: true,
    customLayer: layer && layer !== SSR_LAYER ? layer : undefined,
  };
}

export function hasTraditionalSsrExposes(
  exposes: moduleFederationPlugin.Exposes | undefined,
  options?: { defaultIsService?: boolean },
): boolean {
  const defaultIsService = Boolean(options?.defaultIsService);
  let found = false;
  forEachExposeEntry(exposes, (key, value) => {
    if (
      !found &&
      getTraditionalSsrExposeInfo(key, value, defaultIsService).isTraditional
    ) {
      found = true;
    }
  });
  return found;
}

export function collectCustomExposeLayers(
  exposes: moduleFederationPlugin.Exposes | undefined,
  options?: { defaultIsService?: boolean },
): string[] {
  const defaultIsService = Boolean(options?.defaultIsService);
  const layers = new Set<string>();
  forEachExposeEntry(exposes, (key, value) => {
    const info = getTraditionalSsrExposeInfo(key, value, defaultIsService);
    if (info.isTraditional && info.customLayer) {
      layers.add(info.customLayer);
    }
  });
  return Array.from(layers);
}

function getSharedReactTargetPkg(
  pkg: string,
  value: unknown,
): 'react' | 'react-dom' | undefined {
  const objValue =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as moduleFederationPlugin.SharedConfig)
      : undefined;
  if (pkg === 'react' || pkg === 'react-dom') return pkg;
  if (objValue?.request === 'react' || objValue?.request === 'react-dom') {
    return objValue.request;
  }
  if (objValue?.import === 'react' || objValue?.import === 'react-dom') {
    return objValue.import;
  }
  return undefined;
}

export function hasExplicitNonRscReactLayer(
  shared: moduleFederationPlugin.Shared | undefined,
): boolean {
  if (!shared) return false;
  const checkEntry = (pkg: string, value: unknown): boolean => {
    if (!getSharedReactTargetPkg(pkg, value)) return false;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const cfg = value as moduleFederationPlugin.SharedConfig;
    const issuerLayer =
      typeof cfg.issuerLayer === 'string' ? cfg.issuerLayer.trim() : '';
    const layer = typeof cfg.layer === 'string' ? cfg.layer.trim() : '';
    if (
      (issuerLayer && FORBIDDEN_RSC_SHARED_LAYERS.has(issuerLayer)) ||
      (layer && FORBIDDEN_RSC_SHARED_LAYERS.has(layer))
    ) {
      return false;
    }
    return Boolean(issuerLayer || layer);
  };
  if (Array.isArray(shared)) {
    for (const item of shared) {
      if (item && typeof item === 'object') {
        for (const [pkg, value] of Object.entries(item)) {
          if (checkEntry(pkg, value)) return true;
        }
      }
    }
    return false;
  }
  for (const [pkg, value] of Object.entries(shared)) {
    if (checkEntry(pkg, value)) return true;
  }
  return false;
}

export interface ResolvedPackageEntry {
  entryPath: string;
  version?: string;
}

export type PackageEntryResolver = (
  pkgName: string,
) => ResolvedPackageEntry | undefined;

function isReactServerEntryPath(filePath: string): boolean {
  return /(?:^|[./\\-])react-server(?:[./\\-]|$)/i.test(
    path.basename(filePath),
  );
}

function pickNonRscExportTarget(exp: unknown): string | undefined {
  if (typeof exp === 'string') {
    return isReactServerEntryPath(exp) ? undefined : exp;
  }
  if (!exp || typeof exp !== 'object' || Array.isArray(exp)) {
    return undefined;
  }
  const record = exp as Record<string, unknown>;
  for (const key of ['node', 'require', 'import', 'default']) {
    if (key in record) {
      const target = pickNonRscExportTarget(record[key]);
      if (target) return target;
    }
  }
  return undefined;
}

function extractConcreteVersion(spec: string | undefined): string | undefined {
  if (!spec) return undefined;
  const trimmed = spec.trim();
  if (!trimmed) return undefined;
  return semver.valid(trimmed) ?? semver.minVersion(trimmed)?.version;
}

export function createNonRscPackageEntryResolver(
  appDirectory: string,
  existingVersionResolver?: PackageVersionResolver,
): PackageEntryResolver {
  const memo = new Map<string, ResolvedPackageEntry | undefined>();
  let appRequire: NodeRequire | undefined;
  let resolvePkgVersion = existingVersionResolver;

  return (pkgName: string): ResolvedPackageEntry | undefined => {
    if (!appDirectory) return undefined;
    if (memo.has(pkgName)) return memo.get(pkgName);

    let resolved: ResolvedPackageEntry | undefined;
    try {
      appRequire ??= createRequire(path.join(appDirectory, 'package.json'));
      const pkgJsonPath = resolveInstalledPackageJson(appRequire, pkgName);
      let pkgVersion: string | undefined;
      if (pkgJsonPath) {
        const pkgDir = path.dirname(pkgJsonPath);
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          version?: string;
          main?: string;
          exports?: unknown;
        };
        pkgVersion =
          typeof pkgJson.version === 'string' && pkgJson.version.trim()
            ? pkgJson.version.trim()
            : undefined;
        let exportTarget: string | undefined;
        if (typeof pkgJson.exports === 'string') {
          exportTarget = isReactServerEntryPath(pkgJson.exports)
            ? undefined
            : pkgJson.exports;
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
          resolved = { entryPath: candidate, version: pkgVersion };
        }
      }
      if (!resolved) {
        const direct = appRequire.resolve(pkgName);
        if (
          fs.existsSync(direct) &&
          fs.statSync(direct).isFile() &&
          !isReactServerEntryPath(direct)
        ) {
          let fallbackVersion = pkgVersion;
          if (!fallbackVersion) {
            resolvePkgVersion ??= createPackageVersionResolver(appDirectory);
            fallbackVersion = extractConcreteVersion(
              resolvePkgVersion(pkgName),
            );
          }
          resolved = {
            entryPath: direct,
            ...(fallbackVersion ? { version: fallbackVersion } : {}),
          };
        }
      }
    } catch {
      // Unresolvable from appDirectory (e.g. synthetic test fixture without node_modules).
    }

    memo.set(pkgName, resolved);
    return resolved;
  };
}

function isPhysicalImportPath(spec: unknown): spec is string {
  return (
    typeof spec === 'string' &&
    (path.isAbsolute(spec) || spec.startsWith('./') || spec.startsWith('../'))
  );
}

export function sanitizeRscSharedConfig(
  shared: moduleFederationPlugin.Shared | undefined,
  options: {
    appDirectory: string;
    reactSharing: 'client' | 'paired-client' | 'local' | 'ssr';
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
    createNonRscPackageEntryResolver(options.appDirectory, resolvePkgVersion);
  const extraLayers = (options.extraIssuerLayers ?? []).filter(
    (layer, index, list) =>
      Boolean(layer) &&
      layer !== SSR_LAYER &&
      !FORBIDDEN_RSC_SHARED_LAYERS.has(layer) &&
      list.indexOf(layer) === index,
  );

  type SanitizedSharedEntry = {
    value: string | moduleFederationPlugin.SharedConfig;
    explicitLayer?: boolean;
  };

  const sanitize = (
    pkg: string,
    value: string | moduleFederationPlugin.SharedConfig,
  ): SanitizedSharedEntry[] | undefined => {
    if (
      pkg === 'react-server-dom-rspack' ||
      pkg.startsWith('react-server-dom-rspack/') ||
      pkg === 'react/jsx-runtime' ||
      pkg === 'react/jsx-dev-runtime'
    ) {
      return undefined;
    }
    if (reactSharing === 'client' || reactSharing === 'paired-client') {
      if (isServerOnlySharedEntry(value)) {
        return undefined;
      }
      return [{ value }];
    }
    if (pkg.startsWith('react/') || pkg.startsWith('react-dom/')) {
      return undefined;
    }

    const targetPkg = getSharedReactTargetPkg(pkg, value);
    if (!targetPkg) {
      const hasExplicitNonReactLayer = Boolean(
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        ((typeof value.issuerLayer === 'string' && value.issuerLayer.trim()) ||
          (typeof value.layer === 'string' && value.layer.trim())),
      );
      return [{ value, explicitLayer: hasExplicitNonReactLayer }];
    }

    // Keep React local on the server when issuerLayer is unsupported, in Edge
    // Worker builds, or when no in-process SSR container federation is active.
    if (reactSharing === 'local') return undefined;

    const normalized: moduleFederationPlugin.SharedConfig =
      typeof value === 'string'
        ? value === pkg
          ? {}
          : isRequiredVersion(value)
            ? { requiredVersion: value }
            : { import: value }
        : { ...value };

    const explicitIssuerLayer =
      typeof normalized.issuerLayer === 'string'
        ? normalized.issuerLayer.trim()
        : undefined;
    const explicitLayer =
      typeof normalized.layer === 'string'
        ? normalized.layer.trim()
        : undefined;
    if (
      (explicitIssuerLayer &&
        FORBIDDEN_RSC_SHARED_LAYERS.has(explicitIssuerLayer)) ||
      (explicitLayer && FORBIDDEN_RSC_SHARED_LAYERS.has(explicitLayer))
    ) {
      return undefined;
    }

    // Pin bare React/ReactDOM imports to their non-`react-server` physical entry
    // and exact version so Rspack's ProvideSharedPlugin puts them in
    // `resolved_provide_map` instead of `match_provides` (which ignores
    // `issuerLayer` and would otherwise register `react.react-server.js` into
    // `shareScope.default` when the RSC layer imports `react`).
    let baseEntry: moduleFederationPlugin.SharedConfig = normalized;
    if (normalized.import !== false) {
      const hasExplicitVersion =
        typeof normalized.version === 'string' &&
        normalized.version.trim().length > 0;
      const hasExplicitPhysicalEntry =
        isPhysicalImportPath(normalized.import) &&
        !isReactServerEntryPath(normalized.import);

      if (hasExplicitPhysicalEntry && hasExplicitVersion) {
        baseEntry = normalized;
      } else {
        const resolved =
          normalized.import === undefined || normalized.import === targetPkg
            ? resolvePkgEntry(targetPkg)
            : hasExplicitPhysicalEntry
              ? {
                  entryPath: normalized.import,
                  version: resolvePkgEntry(targetPkg)?.version,
                }
              : undefined;
        const resolvedVersion = hasExplicitVersion
          ? (normalized.version as string).trim()
          : resolved?.version;
        if (!resolved?.entryPath || !resolvedVersion) {
          return undefined;
        }
        baseEntry = {
          ...normalized,
          import: resolved.entryPath,
          ...(normalized.version === undefined
            ? { version: resolvedVersion }
            : {}),
          ...(normalized.shareKey === undefined ? { shareKey: pkg } : {}),
          ...(normalized.packageName === undefined
            ? { packageName: targetPkg }
            : {}),
        };
      }
    }

    if (explicitIssuerLayer) {
      return [
        {
          value: { ...baseEntry, issuerLayer: explicitIssuerLayer },
          explicitLayer: true,
        },
      ];
    }
    if (explicitLayer) {
      return [
        {
          value: { ...baseEntry, issuerLayer: explicitLayer },
          explicitLayer: true,
        },
      ];
    }
    const targetLayers =
      extraLayers.length > 0 ? [SSR_LAYER, ...extraLayers] : [SSR_LAYER];
    return targetLayers.map(issuerLayer => ({
      value: { ...baseEntry, issuerLayer },
      explicitLayer: false,
    }));
  };

  const ssrDedupRegistry = new Map<
    string,
    {
      container: moduleFederationPlugin.SharedObject;
      pkg: string;
      explicitLayer: boolean;
    }
  >();

  const getSsrDedupKey = (
    pkg: string,
    entryValue: string | moduleFederationPlugin.SharedConfig,
  ): string | undefined => {
    if (
      reactSharing !== 'ssr' ||
      typeof entryValue !== 'object' ||
      entryValue === null
    ) {
      return undefined;
    }
    const issuerLayer =
      typeof entryValue.issuerLayer === 'string'
        ? entryValue.issuerLayer.trim()
        : '';
    if (!issuerLayer) return undefined;
    const shareKey =
      typeof entryValue.shareKey === 'string' && entryValue.shareKey.trim()
        ? entryValue.shareKey.trim()
        : pkg;
    return `${shareKey}\0${issuerLayer}`;
  };

  const recordEntry = (
    target: moduleFederationPlugin.SharedObject,
    pkg: string,
    entryValue: string | moduleFederationPlugin.SharedConfig,
    explicitLayer: boolean,
  ): boolean => {
    const dedupKey = getSsrDedupKey(pkg, entryValue);
    if (!dedupKey) {
      target[pkg] = entryValue;
      return true;
    }
    const existing = ssrDedupRegistry.get(dedupKey);
    if (existing) {
      if (existing.explicitLayer && !explicitLayer) {
        return false;
      }
      if (existing.pkg === pkg) {
        existing.container[pkg] = entryValue;
        existing.explicitLayer = explicitLayer;
        return false;
      }
      delete existing.container[existing.pkg];
    }
    target[pkg] = entryValue;
    ssrDedupRegistry.set(dedupKey, {
      container: target,
      pkg,
      explicitLayer,
    });
    return true;
  };

  const filterObject = (entries: moduleFederationPlugin.SharedObject) => {
    const primary: moduleFederationPlugin.SharedObject = {};
    const overflow: moduleFederationPlugin.SharedObject[] = [];
    for (const [pkg, value] of Object.entries(entries)) {
      const sanitized = sanitize(pkg, value);
      if (!sanitized || sanitized.length === 0) continue;
      for (const entry of sanitized) {
        if (!(pkg in primary)) {
          recordEntry(primary, pkg, entry.value, Boolean(entry.explicitLayer));
        } else {
          const extra: moduleFederationPlugin.SharedObject = {};
          if (
            recordEntry(
              extra,
              pkg,
              entry.value,
              Boolean(entry.explicitLayer),
            ) &&
            Object.keys(extra).length > 0
          ) {
            overflow.push(extra);
          }
        }
      }
    }
    return { primary, overflow };
  };

  let filtered: moduleFederationPlugin.Shared | undefined;
  if (Array.isArray(shared)) {
    const list: Array<string | moduleFederationPlugin.SharedObject> = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        const entries = sanitize(item, item);
        if (entries) {
          for (const entry of entries) {
            if (typeof entry.value === 'string') {
              list.push(entry.value);
            } else {
              const target: moduleFederationPlugin.SharedObject = {};
              if (
                recordEntry(
                  target,
                  item,
                  entry.value,
                  Boolean(entry.explicitLayer),
                ) &&
                Object.keys(target).length > 0
              ) {
                list.push(target);
              }
            }
          }
        }
      } else if (item && typeof item === 'object') {
        const { primary, overflow } = filterObject(item);
        if (Object.keys(primary).length) list.push(primary);
        for (const extra of overflow) {
          if (Object.keys(extra).length) list.push(extra);
        }
      }
    }
    filtered = list.filter(
      item => typeof item === 'string' || Object.keys(item).length > 0,
    ) as moduleFederationPlugin.Shared;
  } else if (shared) {
    const { primary, overflow } = filterObject(shared);
    const nonEmptyOverflow = overflow.filter(
      item => Object.keys(item).length > 0,
    );
    if (nonEmptyOverflow.length > 0) {
      const list: moduleFederationPlugin.SharedObject[] = [];
      if (Object.keys(primary).length) list.push(primary);
      list.push(...nonEmptyOverflow);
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
