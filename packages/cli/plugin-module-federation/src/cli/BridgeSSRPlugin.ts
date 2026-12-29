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
    const browserEntry = obj.browser as Record<string, unknown> | string | undefined;
    const importEntry = obj.import as Record<string, unknown> | string | undefined;
    const nodeEntry = obj.node as Record<string, unknown> | string | undefined;
    const candidate =
      (typeof browserEntry === 'object'
        ? ((browserEntry?.import as Record<string, unknown> | undefined)?.default ??
          browserEntry?.import ??
          browserEntry?.default)
        : browserEntry) ??
      obj.default ??
      (typeof importEntry === 'object' ? importEntry?.default : importEntry) ??
      (allowNode
        ? typeof nodeEntry === 'object'
          ? ((nodeEntry?.import as Record<string, unknown> | undefined)?.default ??
            nodeEntry?.default)
          : nodeEntry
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

export const resolveMfReactPackage = (
  searchPaths: string[],
): { packageDir: string; exports: Record<string, any> } => {
  const pkgPath = require.resolve('@module-federation/react/package.json', {
    paths: searchPaths,
  });
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return {
    packageDir: path.dirname(pkgPath),
    exports: pkg.exports || {},
  };
};

const resolveBridgeModules = (appDirectory: string, metaName: string) => {
  const runtimePkg = resolveRuntimePackageJson(appDirectory, metaName);
  const consumerDirectory = runtimePkg?.packageDir ?? appDirectory;
  const { packageDir, exports } = resolveMfReactPackage([
    consumerDirectory,
    __dirname,
  ]);
  return {
    contextModule: resolveExportTarget(packageDir, exports['./ssr']?.import)!,
    indexEdgeModule: resolveExportTarget(
      packageDir,
      exports['.']?.workerd?.import ?? exports['.']?.node?.import,
    ),
    serverEdgeModule: resolveExportTarget(
      packageDir,
      exports['./server']?.workerd?.import ?? exports['./server']?.import,
    ),
    serviceEdgeModule: resolveExportTarget(
      packageDir,
      exports['./service']?.workerd?.import ?? exports['./service/edge']?.import,
    ),
    servicePluginEdgeModule: resolveExportTarget(
      packageDir,
      exports['./service/plugin']?.workerd?.import ??
        exports['./service/plugin']?.node?.import,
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
          indexEdgeModule: undefined,
          serverEdgeModule: undefined,
          serviceEdgeModule: undefined,
          servicePluginEdgeModule: undefined,
        }
      : resolveBridgeModules(compiler.context, this.metaName);
    const {
      contextModule,
      indexEdgeModule,
      serverEdgeModule,
      serviceEdgeModule,
      servicePluginEdgeModule,
    } = resolved;

    compiler.hooks.normalModuleFactory.tap('ModernBridgeSSRPlugin', factory => {
      factory.hooks.beforeResolve.tap('ModernBridgeSSRPlugin', data => {
        if (!data) return;
        const issuerLayer = (data as { contextInfo?: { issuerLayer?: string } })
          .contextInfo?.issuerLayer;
        if (
          data.request === '@module-federation/react/ssr' ||
          (/^\.\/ssr\.[mc]js$/.test(data.request) &&
            /[\\/]@module-federation[\\/]react[\\/]dist$/.test(data.context)) ||
          /[\\/]@module-federation[\\/]react[\\/]dist[\\/]ssr\.[mc]js$/.test(
            data.request,
          )
        ) {
          data.request = contextModule;
        } else if (
          isWorker &&
          serverEdgeModule &&
          data.request === '@module-federation/react/server'
        ) {
          data.request = serverEdgeModule;
        } else if (
          isWorker &&
          serviceEdgeModule &&
          data.request === '@module-federation/react/service'
        ) {
          data.request = serviceEdgeModule;
        } else if (
          isWorker &&
          servicePluginEdgeModule &&
          data.request === '@module-federation/react/service/plugin'
        ) {
          data.request = servicePluginEdgeModule;
        } else if (
          isWorker &&
          indexEdgeModule &&
          data.request === '@module-federation/react'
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
