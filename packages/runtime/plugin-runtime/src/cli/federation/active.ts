import fs from 'node:fs';
import path from 'node:path';

const MF_CONFIG_CANDIDATES = [
  'module-federation.config.ts',
  'module-federation.config.mts',
  'module-federation.config.js',
  'module-federation.config.mjs',
  'module-federation.config.cjs',
];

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
