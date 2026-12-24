import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';
import bridgeServicePlugin from '@module-federation/bridge-react/service-runtime-plugin.node';
import { getServiceConfig, hasServiceConfig } from './serviceConfig';
import {
  mergeServiceServerRemotes,
  servicePolicies,
  type ServiceConsumerServerOptions,
} from './serviceServerConfig';
import { recordSSRRemoteSnapshot } from './ssrRuntimeGraph';

/**
 * Edge / webworker consumer runtime plugin.
 * Consumes remote Service Apps over HTTP/Service Binding NDJSON streams and
 * fails with a clear diagnostic if traditional non-Service remote loading is attempted.
 */
export default function edgeServiceRuntimePlugin(
  options: { name?: string } = {},
  consumer?: ServiceConsumerServerOptions,
): ModuleFederationRuntimePlugin {
  const servicePlugin = bridgeServicePlugin(() => {
    const key = options.name;
    if (!key || !hasServiceConfig(key)) return servicePolicies(consumer);
    return getServiceConfig(key);
  });

  return {
    ...servicePlugin,
    name: 'modern-edge-bridge-service',
    beforeInit(args) {
      if (consumer?.remotes?.length) {
        args.userOptions.remotes = mergeServiceServerRemotes(
          args.userOptions.remotes,
          consumer.remotes,
        );
      }
      return args;
    },
    afterResolve(match) {
      if (match.remoteSnapshot) {
        recordSSRRemoteSnapshot(
          match.origin,
          match.remote.name,
          match.remoteSnapshot,
        );
      }
      return servicePlugin.afterResolve?.(match) ?? match;
    },
    beforeLoadRemote(match) {
      if (match.remoteSnapshot) {
        recordSSRRemoteSnapshot(
          match.origin,
          match.remote.name,
          match.remoteSnapshot,
        );
      }
      const result = servicePlugin.beforeLoadRemote?.(match);
      if (result) return result;
      throw new Error(
        `[Modern.js Module Federation] Remote '${match.id}' is not a Service App (missing servicePath). Edge / webworker SSR only supports Service App remotes (isService: true) because dynamic remote server JS execution (eval/vm) is unavailable in Edge runtimes.`,
      );
    },
    loadEntry({ remoteInfo }) {
      throw new Error(
        `[Modern.js Module Federation] Cannot dynamically load remote entry '${remoteInfo.name}' (${remoteInfo.entry}) in Edge / webworker SSR. Expose it as a Service App (isService: true) instead.`,
      );
    },
  };
}
