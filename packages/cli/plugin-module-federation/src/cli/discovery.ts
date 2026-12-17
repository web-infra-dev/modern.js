import fs from 'node:fs';
import path from 'node:path';
import type {
  DiscoveryOptions,
  DiscoverySnapshotOptions,
  DiscoveryStrategy,
  PluginOptions,
} from '../types';

const RESOLVER_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

export interface ResolvedDiscoverySetup {
  enabled: boolean;
  resolverPath?: string;
  autoRoutes: boolean;
  strategy?: DiscoveryStrategy;
  snapshot?: DiscoverySnapshotOptions;
  idleTimeoutMs?: number;
  maxDepth?: number;
  timeoutMs?: number;
  strictSid?: boolean;
}

export function resolveDiscoveryOptions(
  discovery: PluginOptions['discovery'],
  appDirectory: string,
): ResolvedDiscoverySetup {
  if (!discovery) {
    return { enabled: false, autoRoutes: true };
  }
  const opts: DiscoveryOptions =
    typeof discovery === 'string'
      ? { resolver: discovery }
      : typeof discovery === 'object'
        ? discovery
        : {};
  let resolverPath: string | undefined;
  if (opts.resolver) {
    const base = path.resolve(appDirectory, opts.resolver);
    const matched = RESOLVER_EXTENSIONS.map(ext => `${base}${ext}`).find(
      candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
    );
    if (!matched) {
      throw new Error(
        `[Modern.js Module Federation] Discovery resolver module not found: ${base}`,
      );
    }
    resolverPath = matched;
  }
  return {
    enabled: true,
    resolverPath,
    autoRoutes: opts.autoRoutes ?? true,
    strategy: opts.strategy,
    snapshot: opts.snapshot,
    idleTimeoutMs: opts.idleTimeoutMs,
    maxDepth: opts.maxDepth,
    timeoutMs: opts.timeoutMs,
    strictSid: opts.strictSid,
  };
}

export function writeDiscoveryRuntimePlugin(options: {
  appDirectory: string;
  internalDirectory?: string;
  metaName: string;
  resolverPath?: string;
}): string {
  const dir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  const filePath = path.join(dir, 'mf-discovery-plugin.mjs');
  const mfImport = `@${options.metaName}/runtime/mf`;
  const normalizedResolver = options.resolverPath?.replace(/\\/g, '/');
  const content = normalizedResolver
    ? `import * as resolver from ${JSON.stringify(normalizedResolver)};\nimport { mfDiscoveryPlugin as createDiscoveryPlugin } from ${JSON.stringify(mfImport)};\n\nexport const mfDiscoveryPlugin = (config = {}) =>\n  createDiscoveryPlugin({ ...config, resolver });\n`
    : `import { mfDiscoveryPlugin as createDiscoveryPlugin } from ${JSON.stringify(mfImport)};\n\nexport const mfDiscoveryPlugin = (config = {}) =>\n  createDiscoveryPlugin(config);\n`;

  fs.mkdirSync(dir, { recursive: true });
  if (
    !fs.existsSync(filePath) ||
    fs.readFileSync(filePath, 'utf8') !== content
  ) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
  return filePath;
}
