import fs from 'node:fs';
import path from 'node:path';

const MF_CONFIG_CANDIDATES = [
  'module-federation.config.ts',
  'module-federation.config.mts',
  'module-federation.config.js',
  'module-federation.config.mjs',
  'module-federation.config.cjs',
];

function isNativeEsmPackage(appDirectory: string): boolean {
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

export function isModuleFederationActive(
  mfConfig: unknown,
  appDirectory: string,
): boolean {
  if (mfConfig === false) return false;
  if (mfConfig !== undefined) return true;
  return MF_CONFIG_CANDIDATES.some(filename =>
    fs.existsSync(path.resolve(appDirectory, filename)),
  );
}

export function isModuleFederationReloadableSSR(
  mfConfig: unknown,
  appContext: { appDirectory: string; mfReloadableSSR?: boolean },
): boolean {
  if (typeof appContext.mfReloadableSSR === 'boolean') {
    return appContext.mfReloadableSSR;
  }
  if (!isModuleFederationActive(mfConfig, appContext.appDirectory)) {
    return false;
  }
  if (mfConfig && typeof mfConfig === 'object') {
    const opts = mfConfig as {
      ssr?: unknown;
      secondarySharedTreeShaking?: boolean;
      config?: { manifest?: unknown };
    };
    if (opts.ssr === false || opts.secondarySharedTreeShaking) {
      return false;
    }
    if (opts.config?.manifest === false) {
      return false;
    }
  }
  return !isNativeEsmPackage(appContext.appDirectory);
}
