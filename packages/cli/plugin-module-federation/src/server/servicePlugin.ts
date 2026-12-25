import type { ServerPlugin } from '@modern-js/server-runtime';
import { createBridgeServiceIngressMiddleware } from './service';
import {
  registerServiceConfig,
  unregisterServiceConfig,
} from './serviceConfig';
import {
  mergeServiceServerRemotes,
  servicePolicies,
} from './serviceServerConfig';
import type { ServiceRemote } from '../serviceRemotes';
import {
  createServiceRuntimePluginLoader,
  denyServiceRuntimePluginAccess,
} from './serviceRuntimePlugins';
export default (options: {
  name: string;
  remotes: ServiceRemote[];
  allowDynamicRemotes?: boolean;
  runtimePluginsFile?: string;
  waitForRuntimePlugins?: () => Promise<void>;
}): ServerPlugin => ({
  name: '@modern-js/module-federation/service',
  setup(api) {
    api.onPrepare(() => {
      const ownerId = (api.getServerContext() as any).ssrUpdateOwnerId;
      const config = api.getServerConfig?.().mfService?.consumer;
      const remotes = mergeServiceServerRemotes(
        options.remotes,
        config?.remotes,
      );
      const hasConsumerConfig = Boolean(
        config &&
          (config.remotes?.length ||
            (config.services && Object.keys(config.services).length > 0) ||
            config.allowForwardHeaders?.length ||
            config.serviceOrigin ||
            config.publicOrigin ||
            config.trustedOrigins?.length ||
            config.trustForwardedHeaders ||
            config.timeoutMs !== undefined),
      );
      if (!remotes.length && !options.allowDynamicRemotes && !hasConsumerConfig)
        return;
      const services = servicePolicies(config);
      registerServiceConfig(ownerId || options.name, services, config?.remotes);
      if (options.runtimePluginsFile)
        api.getServerContext().middlewares.unshift({
          name: 'mf-service-private-runtime',
          order: 'pre',
          handler: denyServiceRuntimePluginAccess,
        });
      const context = api.getServerContext();
      const loadPlugins = createServiceRuntimePluginLoader(
        context.distDirectory!,
        options.runtimePluginsFile,
        options.waitForRuntimePlugins,
      );
      let plugins: ReturnType<NonNullable<typeof loadPlugins>> | undefined;
      const preparePlugins =
        loadPlugins &&
        (() => {
          if (!(api.getServerContext() as any).ssrUpdateManager)
            return loadPlugins();
          return (plugins ||= loadPlugins());
        });
      const ingress = createBridgeServiceIngressMiddleware(services, {
        ...config,
        name: options.name,
        ownerId,
        remotes,
        allowDynamicRemotes: options.allowDynamicRemotes,
        plugins: preparePlugins,
      });
      const participants = (context as any).ssrUpdateParticipants || [];
      api.updateServerContext({ ssrUpdateParticipants: participants });
      participants.push({
        dispose: async () => {
          await ingress.dispose();
          unregisterServiceConfig(ownerId || options.name);
        },
        async invalidate() {
          await ingress.dispose();
          plugins = undefined;
        },
        prepare: async () => {
          await preparePlugins?.();
        },
      });
      context.middlewares.push({
        name: 'mf-service-ingress',
        handler: ingress,
      });
    });
  },
});
