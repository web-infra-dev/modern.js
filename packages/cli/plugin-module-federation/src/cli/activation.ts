import fs from 'node:fs';
import path from 'node:path';
import { logger } from '@modern-js/utils';
import type { ModuleFederationConfig, PluginOptions } from '../types';
import { applyAutoShared } from './sharedConfig';

export const LEGACY_PLUGINS = [
  '@modern-js/plugin-module-federation',
  '@modern-js/plugin-module-federation-config',
  '@modern-js/plugin-module-federation-ssr',
];

const MF_CONFIG_CANDIDATES = [
  'module-federation.config.ts',
  'module-federation.config.mts',
  'module-federation.config.js',
  'module-federation.config.mjs',
  'module-federation.config.cjs',
];

const CONTAINER_LEVEL_KEYS = [
  'exposes',
  'remotes',
  'shared',
  'filename',
  'library',
  'runtimePlugins',
  'manifest',
  'dts',
] as const;

function resolveDefaultConfigPath(
  appDirectory: string,
  explicitPath?: string,
): string {
  if (explicitPath) {
    return path.resolve(appDirectory, explicitPath);
  }
  for (const filename of MF_CONFIG_CANDIDATES) {
    const candidate = path.resolve(appDirectory, filename);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.resolve(appDirectory, 'module-federation.config.ts');
}

export function resolveActivation(
  value: ModuleFederationConfig | undefined,
  appDirectory: string,
  isPluginExists: (name: string) => boolean,
): { enabled: boolean; config: PluginOptions; watchPath: string } {
  const config = value && typeof value === 'object' ? { ...value } : {};
  const watchPath = resolveDefaultConfigPath(appDirectory, config.configPath);
  const hasConfigFile = fs.existsSync(watchPath);
  const enabled = value !== false && (value !== undefined || hasConfigFile);
  if (!enabled) return { enabled, config, watchPath };

  const legacy = LEGACY_PLUGINS.find(isPluginExists);
  if (legacy) {
    if (value === undefined) {
      logger.warn(
        `[Modern.js Module Federation] Detected legacy plugin (${legacy}) alongside ${path.basename(watchPath)}; yielding to the legacy plugin. Remove the legacy plugin from "plugins" to migrate to built-in Module Federation.`,
      );
      return { enabled: false, config, watchPath };
    }
    throw new Error(
      `[Modern.js Module Federation] Built-in Module Federation and the legacy plugin (${legacy}) cannot be enabled together. Remove the legacy plugin, or set moduleFederation: false to continue using it.`,
    );
  }

  if (value && typeof value === 'object') {
    const raw = value as Record<string, unknown>;
    const misplaced = CONTAINER_LEVEL_KEYS.filter(key => key in raw);
    if (misplaced.length > 0) {
      throw new Error(
        `[Modern.js Module Federation] Container options (${misplaced.join(', ')}) must be placed under "moduleFederation.config", not directly on "moduleFederation".`,
      );
    }
  }

  if (!config.config && !hasConfigFile) {
    if (config.discovery) {
      if (!config.name) {
        throw new Error(
          '[Modern.js Module Federation] moduleFederation.name is required when enabling moduleFederation.discovery without module-federation.config.ts.',
        );
      }
      const shared = applyAutoShared(
        undefined,
        config.autoShared ?? false,
        appDirectory,
      );
      config.config = {
        name: config.name,
        dts: false,
        ...(shared ? { shared } : {}),
      };
    } else {
      throw new Error(
        `[Modern.js Module Federation] Configuration file not found: ${watchPath}`,
      );
    }
  } else if (config.config && !config.config.name && config.name) {
    config.config = { ...config.config, name: config.name };
  }
  if (!config.config) config.configPath = watchPath;
  return { enabled, config, watchPath };
}
