import {
  ensureAbsolutePath,
  getPort,
  isDev,
  isDevCommand,
} from '@modern-js/utils';
import { getBuildWorkerPayload } from '../../builder/parallel';
import {
  createDefaultConfig,
  isLazyCompilationSafeByDefault,
} from '../../config';
import type {
  AppTools,
  AppToolsNormalizedConfig,
  AppUserConfig,
  CliPlugin,
} from '../../types';
import { isHelpOnlyCommand } from '../analyze/utils';

export default (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-initialize',

  post: [
    '@modern-js/plugin-analyze',
    '@modern-js/plugin-ssr',
    '@modern-js/plugin-document',
    '@modern-js/plugin-router',
    '@modern-js/plugin-polyfill',
  ],

  setup(api) {
    api.config(() => {
      const appContext = api.getAppContext();
      const userConfig = api.getConfig();
      const defaultConfig = createDefaultConfig(appContext);

      // Default-enable lazy compilation for supported dev scenarios (pure CSR
      // and stream SSR; see isLazyCompilationSafeByDefault). api.config() is
      // low priority, so an explicit user `dev.lazyCompilation` always wins.
      if (
        userConfig.dev?.lazyCompilation === undefined &&
        isLazyCompilationSafeByDefault(userConfig)
      ) {
        defaultConfig.dev = {
          ...defaultConfig.dev,
          lazyCompilation: { imports: true, entries: false },
        };
      }

      return defaultConfig as unknown as AppUserConfig;
    });

    api.modifyResolvedConfig(async resolved => {
      let appContext = api.getAppContext();
      const userConfig = api.getConfig();
      // Keep port resolution side-effect-free during config resolution; actual
      // dev port probing runs in `onPrepare` after the command lock check so
      // a rejected dev process never logs "Port X is in use, using port Y".
      const port = getConfiguredPort(resolved);

      appContext = {
        ...appContext,
        port,
        distDirectory: ensureAbsolutePath(
          appContext.appDirectory,
          resolved.output.distPath?.root || 'dist',
        ),
      };

      api.updateAppContext(appContext);

      const normalizedConfig = resolved;

      resolved._raw = userConfig;
      resolved.server = {
        ...(normalizedConfig.server || {}),
        port,
      };
      stabilizeConfig(
        resolved,
        normalizedConfig as AppToolsNormalizedConfig & { plugins: any },
        [
          'source',
          'bff',
          'dev',
          'html',
          'output',
          'tools',
          'plugins',
          'builderPlugins',
          'deploy',
          'performance',
        ],
      );

      return resolved;
    });

    api.onPrepare(async () => {
      if (getBuildWorkerPayload() || isHelpOnlyCommand()) {
        return;
      }
      if (!isDev() || !isDevCommand()) {
        return;
      }
      const resolved = api.getNormalizedConfig();
      const appContext = api.getAppContext();
      const targetPort =
        Number(process.env.PORT) ||
        resolved.server?.port ||
        appContext.port ||
        8080;
      const port = await getPort(targetPort);

      api.updateAppContext({ port });
      if (resolved.server) {
        resolved.server.port = port;
      }
    });
  },
});

function stabilizeConfig<C extends Record<string, any>>(
  resolve: any,
  config: C,
  keys: Array<keyof C>,
) {
  keys.forEach(key => {
    resolve[key] = config[key] || {};
  });
}

function getConfiguredPort(config: AppToolsNormalizedConfig) {
  return Number(process.env.PORT) || config.server?.port || 8080;
}
