import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { yaml } from '@modern-js/utils';
import { isRequiredVersion, type moduleFederationPlugin } from '@module-federation/sdk';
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
  if (!trimmed || trimmed === '*' || trimmed === 'latest' || trimmed === 'next') {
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
  const first = shareKey.split('/')[0];
  return first || undefined;
}

function readAppPackageManifest(appDirectory: string): AppPackageManifest | undefined {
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
        // Ignore unreadable or missing workspace manifest at this directory.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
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
  if (rawEntry === undefined || rawEntry === null) {
    return undefined;
  }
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
      // Ignore unresolvable package.
    }
    return undefined;
  }
}

export function createPackageVersionResolver(appDirectory: string) {
  const appManifest = readAppPackageManifest(appDirectory);
  const cache = new Map<string, string | undefined>();
  let appRequire: NodeRequire | undefined;
  let workspaceCatalogs: PnpmWorkspaceCatalogs | null | undefined;

  const getRequire = () => {
    if (!appRequire) {
      appRequire = createRequire(path.join(appDirectory, 'package.json'));
    }
    return appRequire;
  };

  const getWorkspaceCatalogs = () => {
    if (workspaceCatalogs === undefined) {
      workspaceCatalogs = readNearestPnpmWorkspaceCatalogs(appDirectory);
    }
    return workspaceCatalogs;
  };

  return (basePkg: string): string | undefined => {
    if (cache.has(basePkg)) {
      return cache.get(basePkg);
    }

    const declared =
      appManifest?.dependencies?.[basePkg] ??
      appManifest?.peerDependencies?.[basePkg] ??
      appManifest?.devDependencies?.[basePkg];
    const trimmedDeclared = declared?.trim();

    if (trimmedDeclared && isConcreteSemverRange(trimmedDeclared)) {
      cache.set(basePkg, trimmedDeclared);
      return trimmedDeclared;
    }

    if (trimmedDeclared?.startsWith('catalog:')) {
      const fromCatalog = resolveCatalogVersionSpec(
        getWorkspaceCatalogs(),
        trimmedDeclared,
        basePkg,
      );
      if (fromCatalog) {
        cache.set(basePkg, fromCatalog);
        return fromCatalog;
      }
    }

    let resolved: string | undefined;
    try {
      const pkgJsonPath = resolveInstalledPackageJson(getRequire(), basePkg);
      if (pkgJsonPath) {
        const installed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          version?: string;
        };
        const version = installed.version?.trim();
        if (version) {
          resolved = version.includes('-') ? version : `^${version}`;
        }
      }
    } catch {
      resolved = undefined;
    }

    cache.set(basePkg, resolved);
    return resolved;
  };
}

function backfillSharedObjectEntry(
  key: string,
  value: unknown,
  resolveVersion: (basePkg: string) => string | undefined,
): unknown {
  const basePkg = extractBasePackageName(key);
  if (!basePkg) return value;

  if (typeof value === 'string') {
    // Either an explicit semver shorthand (`{ react: '^19.0.0' }`) or import alias (`{ react: 'react' }`).
    if (value !== key && isRequiredVersion(value)) {
      return value;
    }
    const requiredVersion = resolveVersion(basePkg);
    return requiredVersion ? { import: value, requiredVersion } : value;
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const cfg = value as moduleFederationPlugin.SharedConfig;
    if (cfg.requiredVersion !== undefined) {
      return cfg;
    }
    const targetPkg = cfg.packageName || basePkg;
    const requiredVersion = resolveVersion(targetPkg);
    return requiredVersion ? { ...cfg, requiredVersion } : cfg;
  }

  return value;
}

/**
 * Unify `requiredVersion` across all issuers in the compilation (`src/`, `.modern-js/`,
 * and `node_modules/@module-federation/bridge-react`) using a single O(1) lookup from
 * `<appDirectory>/package.json` (with installed `node_modules/<pkg>/package.json` fallback).
 *
 * This prevents Rspack's per-issuer `ConsumeSharedPlugin` inference from emitting
 * multiple conflicting `ConsumeSharedModule` IDs for the same shared dependency,
 * while avoiding repeated filesystem walks during compilation.
 */
export function resolveSharedRequiredVersions(
  shared: moduleFederationPlugin.Shared | undefined,
  appDirectory: string | undefined,
): moduleFederationPlugin.Shared | undefined {
  if (!shared || !appDirectory) return shared;
  const resolveVersion = createPackageVersionResolver(appDirectory);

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

function toSharedRecord(
  shared: moduleFederationPlugin.Shared | undefined,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!shared) return out;
  if (Array.isArray(shared)) {
    for (const item of shared) {
      if (typeof item === 'string') {
        out[item] = {};
      } else if (item && typeof item === 'object') {
        Object.assign(out, item);
      }
    }
    return out;
  }
  return { ...shared };
}

/**
 * Apply opt-in `moduleFederation.autoShared` presets (`react`, `react-dom`,
 * `react-dom/client` as singletons) without overriding explicit user settings.
 */
export function applyAutoShared(
  shared: moduleFederationPlugin.Shared | undefined,
  autoShared: boolean | AutoSharedOptions | undefined,
  appDirectory: string | undefined,
): moduleFederationPlugin.Shared | undefined {
  if (!shouldEnableAutoSharedReact(autoShared)) {
    return shared;
  }

  const record = toSharedRecord(shared);
  const hasReactDomPrefix = Object.prototype.hasOwnProperty.call(
    record,
    'react-dom/',
  );
  // `'react-dom/'` only matches subpaths (`react-dom/client`, etc.), NOT bare `'react-dom'`.
  const targetKeys = hasReactDomPrefix
    ? ['react', 'react-dom']
    : ['react', 'react-dom', 'react-dom/client'];

  for (const key of targetKeys) {
    const existing = record[key];
    if (existing === undefined) {
      record[key] = { singleton: true };
    } else if (typeof existing === 'string') {
      record[key] =
        existing !== key && isRequiredVersion(existing)
          ? { singleton: true, requiredVersion: existing }
          : { import: existing, singleton: true };
    } else if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
      record[key] = { singleton: true, ...existing };
    }
  }

  return appDirectory
    ? resolveSharedRequiredVersions(record, appDirectory)
    : record;
}
