import fs from 'node:fs';
import path from 'node:path';
import type { Rspack } from '@rsbuild/core';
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

export const resolveExportTarget = (
  packageDir: string,
  entry: unknown,
  options?: { allowNode?: boolean },
): string | undefined => {
  if (!entry) return undefined;
  if (typeof entry === 'string') {
    return require.resolve(path.resolve(packageDir, entry));
  }
  if (typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    const allowNode = options?.allowNode !== false;
    const candidate =
      obj.browser ??
      obj.default ??
      (obj.import as Record<string, unknown> | undefined)?.default ??
      obj.import ??
      (allowNode
        ? ((obj.node as Record<string, unknown> | undefined)?.default ??
          obj.node)
        : undefined);
    if (typeof candidate === 'string') {
      return require.resolve(path.resolve(packageDir, candidate));
    }
  }
  return undefined;
};

export const resolveRuntimePackageJson = (
  appDirectory: string,
  metaName: string,
): { packageDir: string; exports?: Record<string, any> } | undefined => {
  for (const basePkg of [`@${metaName}/runtime`, '@modern-js/runtime']) {
    let resolvedPath: string | undefined;
    try {
      resolvedPath = require.resolve(`${basePkg}/package.json`, {
        paths: [appDirectory, __dirname],
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        let cur = path.resolve(appDirectory);
        for (;;) {
          const candidate = path.join(
            cur,
            'node_modules',
            basePkg,
            'package.json',
          );
          if (fs.existsSync(candidate)) {
            resolvedPath = candidate;
            break;
          }
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      } else if (code !== 'MODULE_NOT_FOUND') {
        throw error;
      }
    }
    if (resolvedPath) {
      const pkg = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      return { packageDir: path.dirname(resolvedPath), exports: pkg.exports };
    }
  }
  return undefined;
};

const resolveBridgeModules = (appDirectory: string, metaName: string) => {
  const runtimePkg = resolveRuntimePackageJson(appDirectory, metaName);
  const consumerDirectory = runtimePkg?.packageDir ?? appDirectory;
  const bridgePackage = require.resolve(
    '@module-federation/bridge-react/package.json',
    { paths: [consumerDirectory, __dirname] },
  );
  const pkg = JSON.parse(fs.readFileSync(bridgePackage, 'utf8'));
  const packageDir = path.dirname(bridgePackage);
  const exports = pkg.exports;
  return {
    contextModule: resolveExportTarget(packageDir, exports['./ssr']?.import)!,
    baseEdgeModule: resolveExportTarget(
      packageDir,
      exports['./base']?.workerd?.import ?? exports['./base']?.node?.import,
    ),
    indexEdgeModule: resolveExportTarget(
      packageDir,
      exports['.']?.workerd?.import ?? exports['.']?.node?.import,
    ),
  };
};

/** Select producer and consumer server lifecycles inside Node and Edge (webworker) builds. */
export class BridgeSSRPlugin {
  constructor(
    private readonly metaName = 'modern-js',
    private readonly contextModule?: string,
    private readonly edgeBridgeStreamPluginPath?: string,
  ) {}

  apply(compiler: Rspack.Compiler) {
    const target = compiler.options.target;
    const isNode = isNodeTarget(target);
    const isWorker = isWebWorkerTarget(target);
    if (!isNode && !isWorker) return;

    const runtimePkg = resolveRuntimePackageJson(
      compiler.context,
      this.metaName,
    );
    const resolveRuntimeSubpath = (subpath: string): string | undefined => {
      if (!runtimePkg?.exports) return undefined;
      try {
        return resolveExportTarget(
          runtimePkg.packageDir,
          runtimePkg.exports[subpath],
        );
      } catch {
        return undefined;
      }
    };
    const runtimeClientMfModule = resolveRuntimeSubpath('./mf');
    const runtimeServerMfModule = resolveRuntimeSubpath('./mf/server');
    const runtimeDiscoveryServerModule = resolveRuntimeSubpath(
      './internal/mf/discovery/server',
    );
    const runtimeProviderServerModule =
      resolveRuntimeSubpath('./mf/provider/server') ??
      resolveRuntimeSubpath('./internal/mf/provider/server');
    const runtimeRouteScopeServerModule = resolveRuntimeSubpath(
      './internal/route-scope/server',
    );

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
          data.request = contextModule;
        } else if (
          /^@module-federation\/bridge-react\/v(?:18|19)$/.test(data.request)
        ) {
          data.request = isWorker
            ? '@module-federation/bridge-react/server-edge'
            : '@module-federation/bridge-react/server';
        } else if (
          isWorker &&
          data.request === '@module-federation/bridge-react/server'
        ) {
          data.request = '@module-federation/bridge-react/server-edge';
        } else if (
          isWorker &&
          baseEdgeModule &&
          data.request === '@module-federation/bridge-react/base'
        ) {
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
          if (
            issuerLayer === 'react-server-components' &&
            runtimeClientMfModule
          ) {
            data.request = runtimeClientMfModule;
          } else {
            data.request =
              runtimeServerMfModule ?? `@${this.metaName}/runtime/mf/server`;
          }
        } else if (
          data.request === `@${this.metaName}/runtime/internal/mf/discovery` ||
          data.request === '@modern-js/runtime/internal/mf/discovery'
        ) {
          data.request =
            runtimeDiscoveryServerModule ??
            `@${this.metaName}/runtime/internal/mf/discovery/server`;
        } else if (
          data.request === `@${this.metaName}/runtime/mf/provider` ||
          data.request === '@modern-js/runtime/mf/provider' ||
          data.request === `@${this.metaName}/runtime/internal/mf/provider` ||
          data.request === '@modern-js/runtime/internal/mf/provider'
        ) {
          data.request =
            runtimeProviderServerModule ??
            `@${this.metaName}/runtime/mf/provider/server`;
        } else if (
          data.request === `@${this.metaName}/runtime/internal/route-scope` ||
          data.request === '@modern-js/runtime/internal/route-scope'
        ) {
          data.request =
            runtimeRouteScopeServerModule ??
            `@${this.metaName}/runtime/internal/route-scope/server`;
        } else if (
          /[\\/]ssr-runtime[\\/]bridgeStreamPlugin\.(?:mjs|js)$/.test(
            data.request,
          )
        ) {
          const variant = isWorker ? 'worker' : 'node';
          data.request =
            (isWorker && this.edgeBridgeStreamPluginPath) ||
            data.request.replace(/\.(mjs|js)$/, `.${variant}.$1`);
        }
      });
    });
  }
}
