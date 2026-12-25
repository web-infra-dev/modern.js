import type { moduleFederationPlugin } from '@module-federation/sdk';
import {
  addServiceProviderMetadata,
  normalizeServiceProviderForwardHeaders,
  type ServiceOptions,
} from '../serviceProvider';

function exposeDisplayKey(expose: { path?: string; name: string }): string {
  return expose.path ?? (expose.name === '.' ? '.' : `./${expose.name}`);
}

export function configureServiceProvider(
  config: moduleFederationPlugin.ModuleFederationPluginOptions,
  options: ServiceOptions | undefined,
  baseUrl: string | string[] | undefined,
  developmentOrigin: () => string | undefined,
  hasServerBuild: () => boolean = () => true,
  hasWorkerBuild: () => boolean = () => false,
) {
  if (config.manifest === false) {
    if (options)
      throw Error('Service provider requires the Module Federation manifest.');
    return;
  }
  // Validate serializable forwardHeaders policy early during configuration setup.
  normalizeServiceProviderForwardHeaders(options?.forwardHeaders);
  const manifest: moduleFederationPlugin.PluginManifestOptions =
    typeof config.manifest === 'object' ? config.manifest : {};
  const additionalData = manifest.additionalData;
  config.manifest = {
    ...manifest,
    collectBridgeMetadata: manifest.collectBridgeMetadata ?? true,
    async additionalData(args) {
      // Explicit Service exports support mixed Service/in-process containers.
      // Only infer Bridge exposes when the app opted in without marking any.
      if (options && !args.stats.exposes.some(expose => expose.isService)) {
        for (const expose of args.stats.exposes) {
          if (expose.render === 'bridge' && expose.isService !== false)
            expose.isService = true;
        }
      }
      if (hasWorkerBuild()) {
        const nonService = args.stats.exposes.find(
          expose =>
            !expose.isService && !exposeDisplayKey(expose).endsWith('.data'),
        );
        if (nonService) {
          throw Error(
            `[Modern.js Module Federation] Expose '${exposeDisplayKey(nonService)}' must set 'isService: true' when building for Edge / webworker SSR. Traditional SSR container loading ('ssrRemoteEntry.js' via eval/vm) is not supported on Edge runtimes.`,
          );
        }
      }
      if (
        args.stats.exposes.some(expose => expose.isService) &&
        !hasServerBuild()
      )
        throw Error(
          'Service App requires a server or worker SSR provider build. Enable producer SSR and Module Federation SSR before exposing a Service App.',
        );
      const fallbackOrigin =
        !options?.origin && args.stats.exposes.some(expose => expose.isService)
          ? developmentOrigin()
          : undefined;
      const stats = addServiceProviderMetadata(
        args.stats,
        options,
        baseUrl,
        fallbackOrigin,
      );
      return (await additionalData?.({ ...args, stats })) || stats;
    },
  };
}
