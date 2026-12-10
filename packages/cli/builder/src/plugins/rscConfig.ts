import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { rspack } from '@rsbuild/core';
import type { RsbuildPlugin, RsbuildTarget, Rspack } from '@rsbuild/core';
import { SERVICE_WORKER_ENVIRONMENT_NAME } from '../shared/utils';

// Constants for RSC configuration
const ASYNC_STORAGE_PATTERN = /universal[/\\]async_storage/;
const RSC_COMMON_LAYER = 'rsc-common';
const ENTRY_NAME_VAR = '__MODERN_JS_ENTRY_NAME';

const createVirtualModule = (content: string) =>
  `data:text/javascript,${encodeURIComponent(content)}`;

const isAsyncStorageExclude = (exclude: unknown) => {
  if (typeof exclude === 'string') {
    return ASYNC_STORAGE_PATTERN.test(exclude);
  }
  if (exclude instanceof RegExp) {
    // Check semantic equivalence instead of relying on `source` string matching
    return (
      exclude.test('universal/async_storage') ||
      exclude.test('universal\\async_storage')
    );
  }
  return false;
};

/**
 * Unified plugin for RSC (React Server Components) configuration
 * Handles:
 * 1. Adding layer configuration to server-side entries
 * 2. Excluding /universal[/\\]async_storage/ from react-server-components layer
 * 3. Adding rsc-common layer for /universal[/\\]async_storage/
 * 4. Adding entry name virtual module for client-side entries
 * 5. Adding 'use server-entry' directive to route components
 */
export interface PluginRscConfigOptions {
  serverEnvironment?: string;
  serverTarget?: RsbuildTarget;
}

export function pluginRscConfig(
  options: PluginRscConfigOptions = {},
): RsbuildPlugin {
  const serverEnvironment = options.serverEnvironment || 'server';
  const serverTarget = options.serverTarget;

  return {
    name: 'builder:rsc-config',
    setup(api) {
      // rsbuild-plugin-rsc merges `output.target = 'node'` onto its server
      // environment. Preserve `web-worker` when compiling RSC for Edge Workers.
      if (serverTarget === 'web-worker') {
        api.modifyRsbuildConfig({
          order: 'post',
          handler(config) {
            const env = config.environments?.[serverEnvironment];
            if (env) {
              env.output = {
                ...env.output,
                target: 'web-worker',
              };
            }
          },
        });
      }

      // Cache for dynamically imported Layers to avoid multiple imports
      let layersCache: { ssr: string; rsc: string } | null = null;
      const getLayers = async () => {
        if (!layersCache) {
          // Dynamically import Layers to avoid CJS -> ESM require() issue
          // rsbuild-plugin-rsc is a pure ESM module (type: "module")
          // Static import in CJS code causes issues in e2e test environments
          const { Layers } = await import('rsbuild-plugin-rsc');
          layersCache = Layers;
        }
        return layersCache;
      };

      const isRscServerEnv = (
        _target: unknown,
        envName: string | undefined,
      ): boolean => envName === serverEnvironment;

      // Add 'use server-entry' directive to route components
      // Match:
      // 1. layout.[tj]sx, page.[tj]sx, and $.[tj]sx files in routes directory (conventional routing)
      // 2. App.[tj]sx files anywhere (self-controlled routing)
      api.modifyBundlerChain({
        handler: (chain, { isServer, isWebWorker, environment }) => {
          if (
            isServer ||
            isWebWorker ||
            environment?.name === serverEnvironment
          ) {
            // SWC's RSC transform injects `react-server-dom-rspack/server` into any
            // `'use client'` file, including files inside pnpm-isolated node_modules
            // packages (e.g. `@modern-js/runtime/mf`). Resolve the package root once
            // from the application context so strict pnpm resolution always succeeds.
            let rsdRspackDir: string | undefined;
            const rsdPackageJson = 'react-server-dom-rspack/package.json';
            const resolveFromRoots = [
              path.join(api.context.rootPath, 'package.json'),
              path.join(process.cwd(), 'package.json'),
            ];
            for (const fromFile of resolveFromRoots) {
              try {
                const scopedRequire = createRequire(fromFile);
                rsdRspackDir = path.dirname(
                  scopedRequire.resolve(rsdPackageJson),
                );
                break;
              } catch {
                // Try the next resolution root.
              }
            }
            if (isWebWorker || serverTarget === 'web-worker') {
              chain.resolve.conditionNames
                .add('workerd')
                .add('worker')
                .add('...');
              // Rspack's built-in SWC RSC transform injects `react-server-dom-rspack/server`
              // or `server.node`. Redirect to the WinterTC-safe `.edge` entries for Edge /
              // webworker builds so zero Node built-ins (`stream`/`crypto`/`util`) are pulled in.
              const serverEdgeTarget = rsdRspackDir
                ? path.join(rsdRspackDir, 'server.edge.js')
                : 'react-server-dom-rspack/server.edge';
              const clientEdgeTarget = rsdRspackDir
                ? path.join(rsdRspackDir, 'client.edge.js')
                : 'react-server-dom-rspack/client.edge';
              chain.resolve.alias.set(
                'react-server-dom-rspack/server$',
                serverEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/server.node$',
                serverEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/client$',
                clientEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/client.node$',
                clientEdgeTarget,
              );
            } else if (rsdRspackDir) {
              const serverEdgeTarget = path.join(
                rsdRspackDir,
                'server.edge.js',
              );
              const clientEdgeTarget = path.join(
                rsdRspackDir,
                'client.edge.js',
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/server$',
                serverEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/server.node$',
                serverEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/client$',
                clientEdgeTarget,
              );
              chain.resolve.alias.set(
                'react-server-dom-rspack/client.node$',
                clientEdgeTarget,
              );
            }
            // Pattern 1: Match route files in routes directory (conventional routing)
            // Matches: layout.tsx, layout.ts, layout.jsx, layout.js
            //         page.tsx, page.ts, page.jsx, page.js
            //         $.tsx, $.ts, $.jsx, $.js
            // Use [/\\] before filename so both Unix (/) and Windows (\) paths match
            const routeFilePattern =
              /[/\\]routes[/\\](?:.*[/\\])?(?:layout|page|\$)\.[tj]sx?$/;

            // Pattern 2: Match App.[tj]sx files anywhere (self-controlled routing)
            // Matches: App.tsx, App.ts, App.jsx, App.js in any directory
            // Note: node_modules is already excluded by the exclude rule
            const appFilePattern = /[/\\]App\.[tj]sx?$/;

            // Combine both patterns
            const combinedPattern = new RegExp(
              `(${routeFilePattern.source}|${appFilePattern.source})`,
            );

            // Resolve compiled loader across CJS (.js), ESM (.mjs), and test (.ts) builds
            const loaderBase = path.resolve(
              __dirname,
              '../shared/rsc/rsc-server-entry-loader',
            );
            let loaderPath: string | undefined;
            for (const ext of ['.mjs', '.js', '.cjs', '.ts']) {
              const candidate = `${loaderBase}${ext}`;
              if (fs.existsSync(candidate)) {
                loaderPath = candidate;
                break;
              }
            }
            if (!loaderPath) {
              try {
                loaderPath = require.resolve(
                  '../shared/rsc/rsc-server-entry-loader',
                );
              } catch {
                loaderPath = loaderBase;
              }
            }

            chain.module
              .rule('rsc-server-entry')
              .test(/\.(tsx?|jsx?)$/)
              .resource(combinedPattern)
              .exclude.add(/node_modules/)
              .end()
              .use('rsc-server-entry-loader')
              .loader(loaderPath)
              .end();
          }
        },
        // Use 'pre' order to ensure it runs before other loaders process the files
        order: 'pre',
      });

      api.modifyRspackConfig(async (config, utils) => {
        // Check if this is a server or Edge worker build by checking target or environment name
        const isServer =
          isRscServerEnv(config.target, utils.environment?.name) ||
          isRscServerEnv(utils.target, utils.environment?.name);

        if (!isServer) {
          return;
        }

        // Dynamically import Layers to avoid CJS -> ESM require() issue
        const Layers = await getLayers();

        // 1. For Edge / web-worker RSC builds, redirect any Node-specific
        // `react-server-dom-rspack/*.node` imports (including those injected by
        // Rspack's built-in RSC transform) to their WinterTC `.edge` equivalents.
        const isWorkerBuild =
          config.target === 'webworker' ||
          utils.target === 'web-worker' ||
          serverTarget === 'web-worker' ||
          utils.environment?.name === SERVICE_WORKER_ENVIRONMENT_NAME;
        if (isWorkerBuild) {
          config.plugins ||= [];
          config.plugins.push(
            new rspack.NormalModuleReplacementPlugin(
              /react-server-dom-rspack[/\\](server|client)\.node(\.js)?$/,
              resource => {
                resource.request = resource.request.replace(
                  /(server|client)\.node(\.js)?$/,
                  '$1.edge$2',
                );
              },
            ),
          );
        }

        // 2. Add layer configuration to server-side entries
        if (config.entry) {
          const entries = config.entry;
          const newEntries: Record<
            string,
            string | string[] | { import: string | string[]; layer: string }
          > = {};

          for (const [entryName, entryValue] of Object.entries(entries)) {
            if (typeof entryValue === 'string') {
              newEntries[entryName] = {
                import: entryValue,
                layer: Layers.ssr,
              };
            } else if (Array.isArray(entryValue)) {
              newEntries[entryName] = {
                import: entryValue,
                layer: Layers.ssr,
              };
            } else if (typeof entryValue === 'object' && entryValue !== null) {
              // If already an object, add or update layer
              newEntries[entryName] = {
                ...entryValue,
                layer: Layers.ssr,
              };
            } else {
              newEntries[entryName] = entryValue;
            }
          }

          config.entry = newEntries;
        }

        // 2. Exclude /universal[/\\]async_storage/ from react-server-components layer
        // 3. Add rsc-common layer for /universal[/\\]async_storage/
        if (config.module?.rules) {
          const rules = config.module.rules as Rspack.RuleSetRule[];

          // Find and modify rules that have layer: 'react-server-components'
          for (const rule of rules) {
            // Check if this rule has layer: 'react-server-components'
            if (rule.layer === Layers.rsc) {
              // Add exclude to the rule
              if (!rule.exclude) {
                rule.exclude = [];
              } else if (!Array.isArray(rule.exclude)) {
                rule.exclude = [rule.exclude];
              }

              // Check if the exclude pattern already exists
              const hasExclude = rule.exclude.some(isAsyncStorageExclude);

              if (!hasExclude) {
                rule.exclude.push(ASYNC_STORAGE_PATTERN);
              }
            }
          }

          // Ensure module.rules is an array
          if (!Array.isArray(config.module.rules)) {
            config.module.rules = [];
          }

          // Add rsc-common rule
          config.module.rules.push({
            resource: ASYNC_STORAGE_PATTERN,
            layer: RSC_COMMON_LAYER,
          });
        }
      });

      // 4. Add entry name virtual module for client-side entries
      api.modifyBundlerChain((chain, { isServer, isWebWorker }) => {
        if (!isServer && !isWebWorker) {
          const entries = chain.entryPoints.entries();
          if (entries && typeof entries === 'object') {
            for (const entryName of Object.keys(entries)) {
              const entryPoint = chain.entry(entryName);
              const code = `window.${ENTRY_NAME_VAR}="${entryName}";`;
              entryPoint.add(createVirtualModule(code));
            }
          }
        }
      });
    },
  };
}

/**
 * Get RSC plugins based on configuration
 * @param enableRsc - Whether RSC is enabled
 * @param internalDirectory - Internal directory path for route matching
 * @param environments - Optional mapping of the RSC plugin's `server`/`client`
 *   environments onto existing Rsbuild environment names. When omitted, the RSC
 *   plugin uses its defaults (`'server'` / `'client'`). Frameworks that already
 *   declare their own environments can point RSC at them instead of having the
 *   plugin create new empty environments (which would otherwise fall back to the
 *   default `./src` entry and fail to resolve).
 * @returns Array of RSC-related plugins
 */
export async function getRscPlugins(
  enableRsc: boolean,
  internalDirectory: string,
  environments?: { server?: string; client?: string },
  serverTarget?: RsbuildTarget,
): Promise<RsbuildPlugin[]> {
  if (enableRsc) {
    const routesFileReg = new RegExp(
      `${internalDirectory.replace(/[/\\]/g, '[/\\\\]')}[/\\\\][^/\\\\]*[/\\\\]routes`,
    );
    // Dynamically import pluginRSC to avoid CJS -> ESM require() issue(e2e test cases in CI)
    // rsbuild-plugin-rsc is a pure ESM module (type: "module")
    // Static import in CJS code causes issues in e2e test environments
    const { pluginRSC } = await import('rsbuild-plugin-rsc');
    return [
      pluginRSC({
        ...(environments ? { environments } : {}),
        layers: {
          ssr: [/mf-rsc-server-/],
          rsc: [
            /render[/\\].*[/\\]server[/\\]rsc/,
            /AppProxy/,
            /mf-rsc-entry-/,
            routesFileReg,
          ],
        },
      }),
      pluginRscConfig({
        serverEnvironment: environments?.server,
        serverTarget,
      }),
    ];
  }
  return [];
}
