import { open as fsOpen } from 'node:fs/promises';
import path from 'path';
import type {
  AppNormalizedConfig,
  AppToolsContext,
} from '@modern-js/app-tools';
import type {
  Entrypoint,
  NestedRouteForCli,
  PageRoute,
  Route,
  RouteLegacy,
  SSRMode,
} from '@modern-js/types';
import {
  fs,
  JS_EXTENSIONS,
  findExists,
  formatImportPath,
  getEntryOptions,
  isSSGEntry,
  slash,
} from '@modern-js/utils';
import { APP_INIT_EXPORTED, TEMP_LOADERS_DIR } from '../constants';
import {
  isModuleFederationActive,
  isModuleFederationReloadableSSR,
} from '../../../cli/federation/active';
import {
  getPathWithoutExt,
  getServerLoadersFile,
  parseModule,
  replaceWithAlias,
} from './utils';

export const routesForServer = ({
  routesForServerLoaderMatches,
  ssg = false,
}: {
  routesForServerLoaderMatches: (NestedRouteForCli | PageRoute)[];
  ssg?: boolean;
}) => {
  const loaders: string[] = [];
  const actions: string[] = [];
  const ssgParamsImports: string[] = [];
  const ssgParamsEntries: string[] = [];
  const loadersMap: Record<
    string,
    {
      routeId: string;
      loaderId: number;
      filePath: string;
      clientData?: boolean;
      inline: boolean;
      route: NestedRouteForCli;
    }
  > = {};
  const traverseRouteTree = (route: NestedRouteForCli | PageRoute): Route => {
    let children: Route['children'];
    if ('children' in route && route.children) {
      children = route?.children?.map(traverseRouteTree);
    }
    let loader: string | undefined;
    let action: string | undefined;

    if (route.type === 'nested') {
      if (ssg && route.ssgParams && route.id && !route.inValidSSRRoute) {
        const name = `ssgParams_${ssgParamsImports.length}`;
        ssgParamsImports.push(
          `import { ssgParams as ${name} } from ${JSON.stringify(slash(route.ssgParams))};`,
        );
        ssgParamsEntries.push(`${JSON.stringify(route.id)}: ${name}`);
      }
      if (route.loader || route.data) {
        loaders.push(route.loader);
        const loaderId = loaders.length - 1;
        loader = `loader_${loaderId}`;
        const inline = Boolean(route.data);
        loadersMap[loader] = {
          loaderId,
          routeId: route.id!,
          filePath: route.data || route.loader,
          clientData: Boolean(route.clientData),
          route,
          inline,
        };
        if (route.action) {
          actions.push(route.action);
          action = `action_${loaders.length - 1}`;
        }
      }
    }

    const finalRoute = {
      ...route,
      loader,
      action,
      children,
    };
    // Parameter generators belong to the build, not to runtime route objects.
    if ('ssgParams' in finalRoute) {
      delete finalRoute.ssgParams;
    }
    return finalRoute;
  };

  let routesCode = `
  export const routes = [
  `;
  for (let i = 0; i < routesForServerLoaderMatches.length; i++) {
    const route = routesForServerLoaderMatches[i];
    if ('type' in route) {
      const keywords = ['loader', 'action'];
      const regs = keywords.map(createMatchReg);
      const newRoute = traverseRouteTree(route);
      const routeStr = JSON.stringify(newRoute, null, 2);
      routesCode += regs
        .reduce((acc, reg) => acc.replace(reg, '$1$2'), routeStr)
        .replace(/\\"/g, '"');
    } else {
      routesCode += `${JSON.stringify(route, null, 2)}`;
    }

    if (i < routesForServerLoaderMatches.length - 1) {
      routesCode += ',';
    }
  }
  routesCode += `\n];`;
  let importLoadersCode = '';
  for (const [key, loaderInfo] of Object.entries(loadersMap)) {
    if (loaderInfo.inline) {
      const { route } = loaderInfo;
      if (route.action) {
        importLoadersCode += `import { loader as ${key}, action as action_${
          loaderInfo.loaderId
        } } from "${slash(loaderInfo.filePath)}";\n`;
      } else {
        importLoadersCode += `import { loader as ${key} } from "${slash(
          loaderInfo.filePath,
        )}";\n`;
      }
    } else {
      importLoadersCode += `import ${key} from "${slash(
        loaderInfo.filePath,
      )}";\n`;
    }
  }

  const code = `
    ${importLoadersCode}
    ${routesCode}
  `;
  return ssg
    ? `${code}\n${ssgParamsImports.join('\n')}\nexport const ssgParams = {${ssgParamsEntries.join(',')}};\n`
    : code;
};

const createMatchReg = (keyword: string) =>
  new RegExp(`("${keyword}":\\s)"([^\n]+)"`, 'g');

async function hasUseClientDirective(
  componentPath: string,
  srcDirectory?: string,
  internalSrcAlias?: string,
): Promise<boolean> {
  let realPath = componentPath;
  if (
    internalSrcAlias &&
    srcDirectory &&
    realPath.startsWith(internalSrcAlias)
  ) {
    realPath = path.join(srcDirectory, realPath.slice(internalSrcAlias.length));
  }
  const filePath = findExists(JS_EXTENSIONS.map(ext => `${realPath}${ext}`));
  if (!filePath) {
    return false;
  }
  let fh;
  try {
    // Only read the first 64 bytes - enough for BOM + whitespace + 'use client' directive
    fh = await fsOpen(filePath, 'r');
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    const content = buf.toString('utf-8', 0, bytesRead).trimStart();
    return (
      content.startsWith("'use client'") || content.startsWith('"use client"')
    );
  } catch {
    return false;
  } finally {
    await fh?.close();
  }
}

export const fileSystemRoutes = async ({
  metaName,
  routes,
  ssrMode,
  nestedRoutesEntry,
  entryName,
  internalDirectory,
  splitRouteChunks = true,
  // Whether the generated routes are for the RSC client bundle.
  // When true, only 'use client' page components will include client-side
  // bundle code (component / lazyImport); all other routes are rendered
  // via the RSC payload from the server.
  isRscClientBundle = false,
  srcDirectory,
  internalSrcAlias,
  writeOutput,
}: {
  metaName: string;
  routes: RouteLegacy[] | (NestedRouteForCli | PageRoute)[];
  ssrMode?: SSRMode;
  nestedRoutesEntry?: string;
  entryName: string;
  internalDirectory: string;
  splitRouteChunks?: boolean;
  isRscClientBundle?: boolean;
  srcDirectory?: string;
  internalSrcAlias?: string;
  writeOutput?: (filename: string, content: string) => Promise<void>;
}) => {
  const components: string[] = [];
  const loadings: string[] = [];
  const errors: string[] = [];
  const loaders: string[] = [];
  const loadersMap: Record<
    string,
    {
      routeId: string;
      loaderId: number;
      filePath: string;
      inValidSSRRoute?: boolean;
      clientData?: boolean;
      inline: boolean;
      route: NestedRouteForCli;
    }
  > = {};
  const configs: string[] = [];
  const configsMap: Record<string, any> = {};

  const loadersMapFile = path.join(
    internalDirectory,
    entryName,
    TEMP_LOADERS_DIR,
    'map.json',
  );

  const importLazyCode = `
    import { lazy } from "react";
    import loadable, { lazy as loadableLazy } from "@${metaName}/runtime/loadable"
  `;

  let rootLayoutCode = ``;
  const getDataLoaderPath = ({
    loaderId,
    clientData,
    action,
    inline,
    routeId,
    inValidSSRRoute,
  }: {
    loaderId: string;
    clientData?: string;
    action: string | false;
    inline: boolean;
    routeId: string;
    inValidSSRRoute?: boolean;
  }) => {
    if (!ssrMode) {
      return '';
    }

    const clientDataStr = clientData
      ? `&clientData=${encodeURIComponent(formatImportPath(clientData))}`
      : '';
    const retain = inValidSSRRoute ?? false;
    if (nestedRoutesEntry) {
      return `?loaderId=${loaderId}${clientDataStr}&action=${
        action ? slash(action) : action
      }&inline=${inline}&routeId=${routeId}&retain=${retain}`;
    }
    return '';
  };

  const createLazyImport = ({
    componentPath,
    routeId,
    webpackChunkName,
    eager,
  }: {
    componentPath: string;
    routeId?: string;
    webpackChunkName?: boolean;
    eager?: boolean;
  }) => {
    const importOptions = webpackChunkName
      ? `/* webpackChunkName: "${routeId}" */  `
      : eager
        ? `/* webpackMode: "eager" */  `
        : '';

    return `() => import(${importOptions}'${formatImportPath(componentPath)}').then(routeModule => handleRouteModule(routeModule, "${routeId}", routeModuleCache))`;
  };

  const traverseRouteTree = async (
    route: NestedRouteForCli | PageRoute,
    isRscClientBundle: boolean,
  ): Promise<Route> => {
    let children: Route['children'];
    if ('children' in route && route.children) {
      children = await Promise.all(
        route.children.map(child =>
          traverseRouteTree(child, isRscClientBundle),
        ),
      );
    }
    let loading: string | undefined;
    let error: string | undefined;
    let loader: string | undefined;
    let action: string | undefined;
    let config: string | undefined;
    let component = '';
    let lazyImport = null;
    if (route.type === 'nested') {
      if (route.loading) {
        loadings.push(route.loading);
        loading = `loading_${loadings.length - 1}`;
      }
      if (route.error) {
        errors.push(route.error);
        error = `error_${errors.length - 1}`;
      }
      const standaloneClientData =
        !ssrMode && !route.loader && !route.data ? route.clientData : undefined;
      if (route.loader || route.data || standaloneClientData) {
        loaders.push(route.loader || standaloneClientData);
        const loaderId = loaders.length - 1;
        loader = `loader_${loaderId}`;
        const inline = Boolean(route.data || standaloneClientData);
        loadersMap[loader] = {
          loaderId,
          routeId: route.id!,
          inValidSSRRoute: route.inValidSSRRoute,
          filePath: route.data || route.loader || standaloneClientData!,
          clientData: Boolean(route.clientData),
          route,
          inline,
        };
        loader = `loader_${loaderId}`;
        if (route.action) {
          action = `action_${loaderId}`;
        }
      }
      if (typeof route.config === 'string') {
        configs.push(route.config);
        const configId = configs.length - 1;
        config = `config_${configId}`;
        configsMap[config] = route.config;
      }

      if (route._component) {
        if (route.isRoot) {
          lazyImport = createLazyImport({
            componentPath: route._component,
            routeId: route.id,
          });
          rootLayoutCode = `import RootLayout from '${formatImportPath(route._component)}'`;
          component = 'RootLayout';
        } else if (splitRouteChunks) {
          lazyImport = createLazyImport({
            componentPath: route._component,
            routeId: route.id,
            webpackChunkName: true,
          });
          // csr and streaming ssr use lazy
          component =
            ssrMode === 'string'
              ? `loadable(${lazyImport})`
              : `lazy(${lazyImport})`;
        } else {
          if (ssrMode === 'string') {
            components.push(route._component);
            component = `component_${components.length - 1}`;
          } else {
            lazyImport = createLazyImport({
              componentPath: route._component,
              routeId: route.id,
              eager: true,
            });
            component = `lazy(${lazyImport})`;
          }
        }
      }
    } else if (route._component) {
      if (splitRouteChunks) {
        lazyImport = `() => import('${formatImportPath(route._component)}')`;
        component = `loadable(${lazyImport})`;
      } else {
        components.push(route._component);
        component = `component_${components.length - 1}`;
      }
    }

    const isClientComponent =
      route.type === 'nested' &&
      Boolean(route._component) &&
      Boolean(srcDirectory) &&
      Boolean(internalSrcAlias) &&
      (await hasUseClientDirective(
        route._component!,
        srcDirectory,
        internalSrcAlias,
      ));

    const shouldIncludeClientBundle = !isRscClientBundle || isClientComponent;

    const finalRoute: any = {
      ...route,
      loading,
      loader,
      action,
      config,
      error,
      children,
      ...(isClientComponent && { isClientComponent: true }),
      ...(shouldIncludeClientBundle && { lazyImport }),
      ...(shouldIncludeClientBundle && route._component && { component }),
    };
    delete finalRoute.ssgParams;
    delete finalRoute._scopeAncestors;
    /**
     * All routing components with loader will add shouldRevalidate
     * but when routeModule does not have a corresponding shouldRevalidate
     * the default shouldRevalidate will be used.
     */
    if (
      route.type === 'nested' &&
      route._component &&
      (route.loader || route.data || (!ssrMode && route.clientData))
    ) {
      finalRoute.shouldRevalidate = `createShouldRevalidate("${route.id}", routeModuleCache)`;
    }
    return finalRoute;
  };

  let routeComponentsCode = `
    export const routes = [
  `;
  for (const route of routes) {
    if ('type' in route) {
      const newRoute = await traverseRouteTree(route, isRscClientBundle);
      const routeStr = JSON.stringify(newRoute, null, 2);
      const keywords = [
        'component',
        'lazyImport',
        'shouldRevalidate',
        'loader',
        'action',
        'loading',
        'error',
        'config',
      ];
      const regs = keywords.map(createMatchReg);
      const newRouteStr = regs
        .reduce((acc, reg) => acc.replace(reg, '$1$2'), routeStr)
        .replace(/"(RootLayout)"/g, '$1')
        .replace(/\\"/g, '"');
      routeComponentsCode += `${newRouteStr},`;
    } else {
      const component = `loadable(() => import('${formatImportPath(route._component)}'))`;
      const finalRoute = {
        ...route,
        component,
      };
      const keywords = ['component', 'lazyImport'];
      const routeStr = JSON.stringify(finalRoute, null, 2);
      const regs = keywords.map(createMatchReg);
      const newRouteStr = regs
        .reduce((acc, reg) => acc.replace(reg, '$1$2'), routeStr)
        .replace(/\\"/g, '"');
      routeComponentsCode += `${newRouteStr},`;
    }
  }
  routeComponentsCode += `\n];`;

  const importLoadingCode = loadings
    .map((loading, index) => {
      return `import loading_${index} from '${formatImportPath(loading)}';\n`;
    })
    .join('');

  const importComponentsCode = components
    .map((component, index) => {
      return `import component_${index} from '${formatImportPath(component)}';\n`;
    })
    .join('');

  const importErrorComponentsCode = errors
    .map((error, index) => {
      return `import error_${index} from '${formatImportPath(error)}';\n`;
    })
    .join('');

  let importLoadersCode = '';

  for (const [key, loaderInfo] of Object.entries(loadersMap)) {
    if (loaderInfo.inline) {
      const { route } = loaderInfo;
      if (route.action) {
        importLoadersCode += `import { loader as ${key}, action as action_${
          loaderInfo.loaderId
        } } from "${slash(loaderInfo.filePath)}${getDataLoaderPath({
          loaderId: key,
          clientData: loaderInfo.route.clientData,
          action: route.action,
          inline: loaderInfo.inline,
          routeId: loaderInfo.routeId,
          inValidSSRRoute: loaderInfo.inValidSSRRoute,
        })}";\n`;
      } else {
        importLoadersCode += `import { loader as ${key} } from "${slash(
          loaderInfo.filePath,
        )}${getDataLoaderPath({
          loaderId: key,
          clientData: loaderInfo.route.clientData,
          action: false,
          inline: loaderInfo.inline,
          routeId: route.id!,
          inValidSSRRoute: loaderInfo.inValidSSRRoute,
        })}";\n`;
      }
    } else {
      importLoadersCode += `import ${key} from "${slash(
        loaderInfo.filePath,
      )}${getDataLoaderPath({
        loaderId: key,
        clientData: loaderInfo.route.clientData,
        action: false,
        inline: loaderInfo.inline,
        routeId: loaderInfo.routeId,
        inValidSSRRoute: loaderInfo.inValidSSRRoute,
      })}";\n`;
    }
  }

  let importConfigsCode = '';

  for (const [key, configPath] of Object.entries(configsMap)) {
    importConfigsCode += `import * as ${key} from "${slash(configPath)}";\n`;
  }

  if (writeOutput) {
    await writeOutput(loadersMapFile, `${JSON.stringify(loadersMap)}\n`);
  } else {
    await fs.ensureFile(loadersMapFile);
    await fs.writeJSON(loadersMapFile, loadersMap);
  }

  const importRuntimeRouterCode = `
    import { createShouldRevalidate, handleRouteModule } from '@${metaName}/runtime/routerHelper';
  `;
  const routeModulesCode = 'const routeModuleCache = Object.create(null);';

  return `
    ${importLazyCode}
    ${!isRscClientBundle ? importComponentsCode : ''}
    ${importRuntimeRouterCode}
    ${!isRscClientBundle ? rootLayoutCode : ''}
    ${importLoadingCode}
    ${importErrorComponentsCode}
    ${importLoadersCode}
    ${importConfigsCode}
    ${routeModulesCode}
    ${routeComponentsCode}
  `;
};

export function ssrLoaderCombinedModule(
  entrypoints: Entrypoint[],
  entrypoint: Entrypoint,
  config: AppNormalizedConfig,
  appContext: AppToolsContext,
) {
  const { entryName, isMainEntry } = entrypoint;
  const { packageName, internalDirectory } = appContext;

  const ssr = getEntryOptions(
    entryName,
    isMainEntry,
    config.server.ssr,
    config.server.ssrByEntries,
    packageName,
  );

  const ssg = isSSGEntry(config, entryName, entrypoints);
  if (entrypoint.nestedRoutesEntry && (ssr || ssg)) {
    const serverLoaderRuntime =
      require.resolve('@modern-js/plugin-data-loader/runtime');
    const serverLoadersFile = getServerLoadersFile(
      internalDirectory,
      entryName,
    );

    const mf = config.moduleFederation;
    const mfEnabled = isModuleFederationActive(mf, appContext.appDirectory);
    const markDynamicFlag = mfEnabled
      ? 'if (Array.isArray(routes)) Object.defineProperty(routes, "__mfDynamicChildLayouts", { value: true, configurable: true });'
      : '';
    const combinedModule = mfEnabled
      ? `import { routes } from "${slash(serverLoadersFile)}"; ${markDynamicFlag} export * from "${slash(
          serverLoaderRuntime,
        )}"; export * from "${slash(serverLoadersFile)}";`
      : `export * from "${slash(
          serverLoaderRuntime,
        )}"; export * from "${slash(serverLoadersFile)}"`;

    const reloadableSSR = isModuleFederationReloadableSSR(
      mf,
      appContext as { appDirectory: string; mfReloadableSSR?: boolean },
    );
    if (!config.source.enableAsyncEntry && !reloadableSSR) {
      return combinedModule;
    }

    return `
    async function loadModules() {
      const [moduleA, moduleB] = await Promise.all([
        import("${slash(serverLoaderRuntime)}"),
        import("${slash(serverLoadersFile)}")
      ]);
      ${
        mfEnabled
          ? 'if (Array.isArray(moduleB.routes)) Object.defineProperty(moduleB.routes, "__mfDynamicChildLayouts", { value: true, configurable: true });'
          : ''
      }
      return {
        ...moduleA,
        ...moduleB
      };
    }

    export { loadModules };
    `;
  }
  return null;
}

export const runtimeGlobalContext = async ({
  entryName,
  metaName,
  srcDirectory,
  nestedRoutesEntry,
  internalSrcAlias,
  globalApp,
  rscType = false,
  basename,
}: {
  entryName: string;
  metaName: string;
  srcDirectory: string;
  nestedRoutesEntry?: string;
  internalSrcAlias: string;
  globalApp?: string | false;
  rscType?: 'server' | 'client' | false;
  basename?: string;
}) => {
  const imports = [
    `import { setGlobalContext } from '@${metaName}/runtime/context';`,
  ];
  if (nestedRoutesEntry) {
    const rootLayoutPath = path.join(nestedRoutesEntry, 'layout');
    const rootLayoutFile = findExists(
      ['.js', '.ts', '.jsx', '.tsx'].map(ext => `${rootLayoutPath}${ext}`),
    );
    if (rootLayoutFile) {
      const rootLayoutBuffer = await fs.readFile(rootLayoutFile);
      const rootLayout = rootLayoutBuffer.toString();
      const [, moduleExports] = await parseModule({
        source: rootLayout.toString(),
        filename: rootLayoutFile,
      });
      const hasAppInit = moduleExports.some(e => e.n === APP_INIT_EXPORTED);
      const layoutPath = formatImportPath(
        getPathWithoutExt(
          replaceWithAlias(srcDirectory, rootLayoutFile, internalSrcAlias),
        ),
      );
      if (hasAppInit) {
        imports.push(`import { init as appInit } from '${layoutPath}';`);
      } else {
        imports.push(`let appInit;`);
      }
    } else {
      imports.push(`let appInit;`);
    }
  } else {
    imports.push(`let appInit;`);
  }

  if (globalApp) {
    imports.push(
      `import layoutApp from '${formatImportPath(
        globalApp.replace(srcDirectory, internalSrcAlias),
      )}';`,
    );
  } else {
    imports.push(`let layoutApp;`);
  }

  const isClient = rscType === 'client';
  const enableRsc = Boolean(rscType);

  if (isClient) {
    return `${imports.join('\n')}

    import { routes } from './routes';

    const entryName = '${entryName}';
    const basename = '${basename || '/'}';
      setGlobalContext({
        entryName,
        layoutApp,
        routes,
        appInit,
        basename,
        isRscClient: true,
        enableRsc: true,
      });
    `;
  } else {
    return `${imports.join('\n')}

    import { routes } from './routes';

    const entryName = '${entryName}';
    const basename = '${basename || '/'}';
      setGlobalContext({
        entryName,
        layoutApp,
        routes,
        appInit,
        basename,
        enableRsc: ${enableRsc},
      });
    `;
  }
};
