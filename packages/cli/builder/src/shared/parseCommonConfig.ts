import {
  type ResolveConfig,
  type RsbuildConfig,
  type RsbuildPlugin,
  mergeRsbuildConfig,
} from '@rsbuild/core';
import { pluginCssMinimizer } from '@rsbuild/plugin-css-minimizer';
import { pluginLess } from '@rsbuild/plugin-less';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginSass } from '@rsbuild/plugin-sass';
import { pluginDevtool } from '../plugins/devtools';
import { pluginEmitRouteFile } from '../plugins/emitRouteFile';
import { pluginEnvironmentDefaults } from '../plugins/environmentDefaults';
import { pluginGlobalVars } from '../plugins/globalVars';
import { pluginHtmlMinifierTerser } from '../plugins/htmlMinify';
import { pluginRuntimeChunk } from '../plugins/runtimeChunk';
import type { BuilderConfig, CreateBuilderCommonOptions } from '../types';
import { transformToRsbuildServerOptions } from './devServer';
import {
  normalizeLessOptions,
  normalizeSassOptions,
  resolveSvgrOptions,
} from './pluginOptions';
import { NODE_MODULES_REGEX } from './utils';

const CSS_MODULES_REGEX = /\.modules?\.\w+$/i;
const GLOBAL_CSS_REGEX = /\.global\.\w+$/;

/** Determine if a file path is a CSS module when disableCssModuleExtension is enabled. */
export const isLooseCssModules = (path: string) => {
  if (NODE_MODULES_REGEX.test(path)) {
    return CSS_MODULES_REGEX.test(path);
  }
  return !GLOBAL_CSS_REGEX.test(path);
};

function removeUndefinedKey(obj: { [key: string]: any }) {
  Object.keys(obj).forEach(key => {
    if (obj[key] === undefined) {
      delete obj[key];
    }
  });

  return obj;
}

export async function parseCommonConfig(
  builderConfig: BuilderConfig,
  options?: CreateBuilderCommonOptions,
): Promise<{
  rsbuildConfig: RsbuildConfig;
  rsbuildPlugins: RsbuildPlugin[];
}> {
  const frameworkConfigPath = options?.frameworkConfigPath;

  const {
    plugins: [...plugins] = [],
    splitChunks,
    performance: { ...performanceConfig } = {},
    output: {
      module = false,
      enableCssModuleTSDeclaration,
      disableCssModuleExtension,
      disableTsChecker,
      disableSvgr,
      svgDefaultExport,
      assetsRetry,
      enableAssetManifest,
      sourceMap,
      convertToRem,
      polyfill,
      dataUriLimit = 10000,
      distPath = {},
      ...outputConfig
    } = {},
    html: { outputStructure, appIcon, ...htmlConfig } = {},
    source: {
      alias,
      globalVars,
      transformImport,
      reactCompiler,
      ...sourceConfig
    } = {},
    dev = {},
    server = {},
    security: { checkSyntax, sri: _sri, ...securityConfig } = {},
    tools: {
      devServer,
      tsChecker,
      minifyCss,
      less,
      sass,
      svgr,
      htmlPlugin,
      autoprefixer: _autoprefixer,
      ...toolsConfig
    } = {},
    environments = {},
    resolve = {},
  } = builderConfig;

  let combinedAlias;
  if (alias || resolve.alias) {
    combinedAlias = ([] as unknown[])
      .concat(alias ?? [])
      .concat(resolve.alias ?? []) as ResolveConfig['alias'];
  }

  const rsbuildConfig: RsbuildConfig = {
    plugins,
    splitChunks,
    output: {
      polyfill: polyfill === 'ua' ? 'off' : polyfill,
      dataUriLimit,
      sourceMap,
      module,
      ...outputConfig,
    },
    resolve: {
      ...resolve,
      alias: combinedAlias,
    },
    source: sourceConfig,
    performance: performanceConfig,
    html: htmlConfig,
    tools: toolsConfig,
    security: securityConfig,
    environments,
  };

  // In a merged config chain, a bare `true` would replace the HTML options
  // from earlier plugins instead of keeping them for the next callback.
  const normalizeHtmlPluginOption = <T>(option: T) =>
    option === true ? {} : option;
  rsbuildConfig.tools!.htmlPlugin = Array.isArray(htmlPlugin)
    ? htmlPlugin.map(normalizeHtmlPluginOption)
    : normalizeHtmlPluginOption(htmlPlugin);

  rsbuildConfig.tools!.lightningcssLoader ??= false;

  const { html = {}, output = {}, source = {} } = rsbuildConfig;

  source.transformImport =
    transformImport === false ? () => [] : transformImport;

  if (!source.decorators) {
    source.decorators = {
      version: 'legacy',
    };
  }

  output.charset ??= 'ascii';

  /**
   * The default value in Rsbuild of `sourceMap.css` is `false` in development mode
   * In Modern.js, we need to set it to `true` if user not set it
   */
  if (typeof output.sourceMap !== 'boolean') {
    output.sourceMap ||= {};
    output.sourceMap.css ??= process.env.NODE_ENV !== 'production';
  }

  const { server: _server, worker: _worker, ...rsbuildDistPath } = distPath;

  output.distPath = rsbuildDistPath;
  output.distPath.html ??= 'html';

  output.polyfill ??= 'entry';

  if (disableCssModuleExtension) {
    output.cssModules ||= {};
    // priority: output.cssModules.auto -> disableCssModuleExtension
    output.cssModules.auto ??= isLooseCssModules;
  }

  const extraConfig: RsbuildConfig = {};
  extraConfig.html ||= {};

  extraConfig.html.outputStructure = outputStructure ?? 'nested';

  html.title ??= '';

  html.appIcon = appIcon;

  extraConfig.tools ??= {};

  if (htmlPlugin !== false) {
    // compat template title and meta params
    extraConfig.tools.htmlPlugin = config => {
      const defaultTemplateParameters = {
        title: config.title,
        meta: undefined,
        mountId: html.mountId,
      };

      if (typeof config.templateParameters === 'function') {
        const originFn = config.templateParameters;

        config.templateParameters = async (...args) => {
          const res = await originFn(...args);
          return {
            ...defaultTemplateParameters,
            ...res,
          };
        };
      } else {
        config.templateParameters = {
          ...defaultTemplateParameters,
          ...config.templateParameters,
        };
      }
    };
  }

  if (!dev.lazyCompilation) {
    dev.lazyCompilation = false;
  }

  const { rsbuildDev, rsbuildServer } = transformToRsbuildServerOptions(
    dev || {},
    devServer || {},
    server || {},
  );

  rsbuildConfig.server = removeUndefinedKey(rsbuildServer);
  rsbuildConfig.dev = removeUndefinedKey(rsbuildDev);
  rsbuildConfig.html = html;
  rsbuildConfig.output = output;

  const rsbuildPlugins: RsbuildPlugin[] = [
    pluginGlobalVars(globalVars),
    pluginDevtool({
      sourceMap,
    }),
    pluginEmitRouteFile(),
    pluginSass(normalizeSassOptions(sass)),
    pluginLess(normalizeLessOptions(less)),
    pluginEnvironmentDefaults(distPath),
    pluginHtmlMinifierTerser(),
  ];

  if (checkSyntax) {
    const { pluginCheckSyntax } = await import('@rsbuild/plugin-check-syntax');
    rsbuildPlugins.push(
      pluginCheckSyntax(typeof checkSyntax === 'boolean' ? {} : checkSyntax),
    );
  }

  if (!disableTsChecker) {
    const { pluginTypeCheck } = await import('@rsbuild/plugin-type-check');
    rsbuildPlugins.push(
      pluginTypeCheck({
        tsCheckerOptions: tsChecker,
      }),
    );
    const { pluginTsconfigUpgradeHint } =
      await import('../plugins/tsconfigUpgradeHint');
    rsbuildPlugins.push(
      pluginTsconfigUpgradeHint(options?.tsconfigUpgradeHint),
    );
  }

  if (convertToRem) {
    const { pluginRem } = await import('@rsbuild/plugin-rem');
    rsbuildPlugins.push(
      pluginRem(typeof convertToRem === 'boolean' ? {} : convertToRem),
    );
  }

  if (enableCssModuleTSDeclaration) {
    const { pluginTypedCSSModules } =
      await import('@rsbuild/plugin-typed-css-modules');
    rsbuildPlugins.push(pluginTypedCSSModules());

    if (!disableTsChecker) {
      const { pluginTypedCssModulesTypeCheckOrder } =
        await import('../plugins/typedCssModulesTypeCheckOrder');
      rsbuildPlugins.push(pluginTypedCssModulesTypeCheckOrder());
    }
  }

  rsbuildPlugins.push(
    pluginRuntimeChunk(builderConfig.output?.disableInlineRuntimeChunk),
  );

  const { sourceBuild } = builderConfig.experiments || {};
  if (sourceBuild) {
    const { pluginSourceBuild } = await import('@rsbuild/plugin-source-build');

    rsbuildPlugins.push(
      pluginSourceBuild(sourceBuild === true ? {} : sourceBuild),
    );
  }

  rsbuildPlugins.push(
    pluginReact(reactCompiler !== undefined ? { reactCompiler } : {}),
  );

  const svgrOptions = resolveSvgrOptions({
    svgr,
    disableSvgr,
    svgDefaultExport,
  });
  if (svgrOptions !== false) {
    const { pluginSvgr } = await import('@rsbuild/plugin-svgr');
    rsbuildPlugins.push(pluginSvgr(svgrOptions));
  }

  // assetsRetry inject should be later
  if (assetsRetry) {
    const { pluginAssetsRetry } = await import('@rsbuild/plugin-assets-retry');
    rsbuildPlugins.push(pluginAssetsRetry(assetsRetry));
  }

  if (frameworkConfigPath && performanceConfig.buildCache !== false) {
    const buildCache =
      typeof performanceConfig.buildCache === 'object'
        ? performanceConfig.buildCache
        : {};
    rsbuildConfig.performance!.buildCache = {
      ...buildCache,
      buildDependencies: [
        frameworkConfigPath,
        ...(buildCache.buildDependencies || []),
      ],
    };
  }

  rsbuildPlugins.push(
    pluginCssMinimizer({
      pluginOptions: minifyCss,
    }),
  );

  if (enableAssetManifest) {
    const { pluginManifest } = await import('../plugins/manifest');
    rsbuildPlugins.push(pluginManifest());
  }

  return {
    rsbuildConfig: mergeRsbuildConfig(rsbuildConfig, extraConfig),
    rsbuildPlugins,
  };
}
