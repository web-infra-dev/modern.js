import type { Rspack } from '@rsbuild/core';
import path from 'node:path';
import fs from 'node:fs';
import { isNodeTarget, isWebWorkerTarget } from './utils';

export const getBridgeSSRRuntimePlugin = (cliDirectory: string) => ({
  name: 'bridgeStream',
  // Both CLI formats inject ESM so the provider and consumer share one context.
  path: path.resolve(
    cliDirectory,
    '../../esm/ssr-runtime/bridgeStreamPlugin.mjs',
  ),
  config: {},
});

const resolveBridgePackage = (appDirectory: string, metaName: string) => {
  let consumerDirectory = appDirectory;
  try {
    consumerDirectory = path.dirname(
      require.resolve(`@${metaName}/runtime/package.json`, {
        paths: [appDirectory],
      }),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND')
      throw error;
    // Explicit non-React entries can enable MF without installing the runtime.
  }
  const bridgePackage = require.resolve(
    '@module-federation/bridge-react/package.json',
    { paths: [consumerDirectory, __dirname] },
  );
  const pkg = JSON.parse(fs.readFileSync(bridgePackage, 'utf8'));
  const packageDir = path.dirname(bridgePackage);
  return { packageDir, exports: pkg.exports };
};

const resolveExportTarget = (
  packageDir: string,
  entry: any,
): string | undefined => {
  if (!entry) return undefined;
  const target =
    typeof entry === 'string'
      ? entry
      : typeof entry.default === 'string'
        ? entry.default
        : undefined;
  return target ? require.resolve(path.resolve(packageDir, target)) : undefined;
};

const resolveBridgeModules = (appDirectory: string, metaName: string) => {
  const { packageDir, exports } = resolveBridgePackage(appDirectory, metaName);
  const contextModule = resolveExportTarget(
    packageDir,
    exports['./ssr']?.import,
  )!;
  const baseEdgeModule = resolveExportTarget(
    packageDir,
    exports['./base']?.workerd?.import ?? exports['./base']?.node?.import,
  );
  const indexEdgeModule = resolveExportTarget(
    packageDir,
    exports['.']?.workerd?.import ?? exports['.']?.node?.import,
  );
  return { contextModule, baseEdgeModule, indexEdgeModule };
};

/** Select producer and consumer server lifecycles inside Node and Edge (webworker) builds. */
export class BridgeSSRPlugin {
  constructor(
    private readonly metaName = 'modern-js',
    private readonly contextModule?: string,
  ) {}

  apply(compiler: Rspack.Compiler) {
    const target = compiler.options.target;
    const isNode = isNodeTarget(target);
    const isWorker = isWebWorkerTarget(target);
    if (!isNode && !isWorker) return;

    const resolveRuntimeClientMf = () => {
      try {
        const runtimePkg = require.resolve(
          `@${this.metaName}/runtime/package.json`,
          {
            paths: [compiler.context, __dirname],
          },
        );
        const pkg = JSON.parse(fs.readFileSync(runtimePkg, 'utf8'));
        const entry = resolveExportTarget(
          path.dirname(runtimePkg),
          pkg.exports?.['./mf']?.default,
        );
        return entry;
      } catch {
        return undefined;
      }
    };
    const runtimeClientMfModule = resolveRuntimeClientMf();

    const resolved = this.contextModule
      ? {
          contextModule: this.contextModule,
          baseEdgeModule: undefined,
          indexEdgeModule: undefined,
        }
      : resolveBridgeModules(compiler.context, this.metaName);
    const { contextModule, baseEdgeModule, indexEdgeModule } = resolved;

    compiler.hooks.normalModuleFactory.tap('ModernBridgeSSRPlugin', factory => {
      factory.hooks.beforeResolve.tap('ModernBridgeSSRPlugin', data => {
        if (!data) return;
        const issuerLayer = (data as { contextInfo?: { issuerLayer?: string } })
          .contextInfo?.issuerLayer;
        if (
          data.request === '@module-federation/bridge-react/ssr' ||
          (/^\.\/ssr\.(?:[mc]js|(?:es|cjs)\.js)$/.test(data.request) &&
            /[\\/]bridge-react[\\/]dist$/.test(data.context)) ||
          /[\\/]bridge-react[\\/]dist[\\/]ssr\.(?:[mc]js|(?:es|cjs)\.js)$/.test(
            data.request,
          )
        ) {
          // pnpm peer variants and CJS/ESM must share the Host's SSR context.
          // This entry contains no Router, provider or request-global state.
          data.request = contextModule;
        } else if (
          /^@module-federation\/bridge-react\/v(?:18|19)$/.test(data.request)
        ) {
          // An expose's server/worker artifact uses the stream producer, even when its
          // source names the React-version browser entry. Web builds keep it.
          data.request = isWorker
            ? '@module-federation/bridge-react/server-edge'
            : '@module-federation/bridge-react/server';
        } else if (
          isWorker &&
          data.request === '@module-federation/bridge-react/server'
        ) {
          // Edge / webworker builds select the WinterTC server producer entry (zero node:*).
          data.request = '@module-federation/bridge-react/server-edge';
        } else if (
          isWorker &&
          baseEdgeModule &&
          data.request === '@module-federation/bridge-react/base'
        ) {
          // Edge / webworker builds select the WinterTC DOM-free consumer entry.
          data.request = baseEdgeModule;
        } else if (
          isWorker &&
          indexEdgeModule &&
          data.request === '@module-federation/bridge-react'
        ) {
          data.request = indexEdgeModule;
        } else if (
          data.request === `@${this.metaName}/runtime/mf` ||
          data.request === '@modern-js/runtime/mf'
        ) {
          // Inside RSC (`react-server-components` layer), resolve to the client
          // `'use client'` module path so ServerPlugin and ClientPlugin share the
          // exact same Client Manifest module ID while Layers.ssr still selects
          // the server/edge `@module-federation/bridge-react/base` entry.
          if (
            issuerLayer === 'react-server-components' &&
            runtimeClientMfModule
          ) {
            data.request = runtimeClientMfModule;
          } else {
            data.request = '@modern-js/runtime/mf/server';
          }
        } else if (
          data.request === `@${this.metaName}/runtime/internal/route-scope` ||
          data.request === '@modern-js/runtime/internal/route-scope'
        ) {
          data.request = '@modern-js/runtime/internal/route-scope/server';
        } else if (
          /[\\/]ssr-runtime[\\/]bridgeStreamPlugin\.(?:mjs|js)$/.test(
            data.request,
          )
        ) {
          const variant = isWorker ? 'worker' : 'node';
          data.request = data.request.replace(/\.(mjs|js)$/, `.${variant}.$1`);
        }
      });
    });
  }
}
