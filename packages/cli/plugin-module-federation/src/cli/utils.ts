import fs from 'node:fs';
import path from 'node:path';
import type { Rspack } from '@rsbuild/core';

export type ConfigType = Rspack.Configuration;

export const isWebTarget = (target: unknown) => {
  const WEB_TARGET = 'web';
  if (Array.isArray(target)) {
    return target.includes(WEB_TARGET);
  } else if (typeof target === 'string') {
    return target === WEB_TARGET;
  }
  return false;
};

export const isWebWorkerTarget = (target: unknown) => {
  const isWorkerValue = (value: unknown) =>
    value === 'webworker' || value === 'web-worker';
  if (Array.isArray(target)) {
    return target.some(isWorkerValue);
  }
  return isWorkerValue(target);
};

export const isNodeTarget = (target: unknown) => {
  const isNodeValue = (value: unknown) =>
    typeof value === 'string' && /^(?:async-)?node(?:\d.*)?$/.test(value);
  if (Array.isArray(target)) {
    return target.some(isNodeValue);
  }
  return isNodeValue(target);
};

/**
 * Returns true when the Modern.js application is configured exclusively for an
 * Edge / WebWorker server runtime (no Node server runtime plugins should be registered).
 */
export const isEdgeWorkerOnlyConfig = (
  modernjsConfig:
    | {
        deploy?: { worker?: { ssr?: unknown } };
        output?: { target?: unknown };
        environments?: Record<string, { output?: { target?: unknown } }>;
      }
    | undefined,
): boolean => {
  if (!modernjsConfig) return false;
  if (
    modernjsConfig.environments &&
    typeof modernjsConfig.environments === 'object'
  ) {
    const targets = Object.values(modernjsConfig.environments)
      .map(env => env?.output?.target)
      .filter(target => target !== undefined);
    if (targets.length > 0) {
      const hasWorker = targets.some(isWebWorkerTarget);
      const hasNode = targets.some(isNodeTarget);
      if (hasWorker && !hasNode) return true;
    }
  }
  if (
    modernjsConfig.output?.target !== undefined &&
    isWebWorkerTarget(modernjsConfig.output.target) &&
    !isNodeTarget(modernjsConfig.output.target)
  ) {
    return true;
  }
  if (Boolean(modernjsConfig.deploy?.worker?.ssr) && !isDev()) {
    return true;
  }
  return false;
};

export const skipByTarget = (_target: unknown) => false;

export function isDev() {
  return process.env.NODE_ENV === 'development';
}

export function isNativeEsmPackage(appDirectory?: string): boolean {
  if (!appDirectory) return false;
  let dir = path.resolve(appDirectory);
  for (;;) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        return pkg?.type === 'module';
      } catch {
        return false;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Prefer the browser/worker-safe dist/esm build (which has no `node:module` shim)
// for plugins bundled into web or webworker targets.
export function resolveUniversalInternalPlugin(relativePath: string): string {
  const normalized = relativePath.replace(/^\.\.\//, '');
  const esmCandidate = path.resolve(
    __dirname,
    '../../esm',
    `${normalized}.mjs`,
  );
  if (fs.existsSync(esmCandidate)) {
    return esmCandidate;
  }
  return resolveInternalPlugin(relativePath);
}

// Node ESM and CJS artifacts have different extensions. Resolve relative to
// this package rather than the application's dependency tree.
export function resolveInternalPlugin(relativePath: string): string {
  const extension = process.env.MODERN_LIB_FORMAT === 'esm' ? '.mjs' : '.js';
  const candidate = path.resolve(__dirname, relativePath + extension);
  try {
    return require.resolve(candidate);
  } catch (error) {
    for (const ext of ['.ts', '.tsx']) {
      const source = path.resolve(__dirname, relativePath + ext);
      if (fs.existsSync(source)) return source;
    }
    throw error;
  }
}
