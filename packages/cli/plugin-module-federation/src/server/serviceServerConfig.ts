import type { BridgeServiceProxyOptions } from '@module-federation/bridge-react/service';
import type {
  BridgeServiceHandlerOptions,
  BridgeServices,
} from '@module-federation/bridge-react/service-edge';
import type { ServiceRemote } from '../serviceRemotes';

export type ServiceProducerServerOptions = Pick<
  BridgeServiceHandlerOptions,
  'cache' | 'cors' | 'authorize'
> & {
  /** Node only: load this producer's own server bundles from disk (default true). */
  localBundles?: boolean;
};

export type ServiceConsumerServerOptions = Pick<
  BridgeServiceProxyOptions,
  | 'publicOrigin'
  | 'trustedOrigins'
  | 'trustForwardedHeaders'
  | 'allowForwardHeaders'
  | 'serviceOrigin'
> & {
  services?: BridgeServices;
  /** Override or add server-trusted manifest registrations, by canonical name or alias. */
  remotes?: ServiceRemote[];
};

export interface ServiceServerOptions {
  provider?: ServiceProducerServerOptions;
  consumer?: ServiceConsumerServerOptions;
}

declare module '@modern-js/server-core' {
  interface ServerConfig {
    /** Server-only Service App governance. */
    mfService?: ServiceServerOptions;
  }
}

export function servicePolicies(
  options?: ServiceConsumerServerOptions,
): BridgeServices {
  return {
    ...options?.services,
    '*': {
      allowForwardHeaders: options?.allowForwardHeaders
        ? [...options.allowForwardHeaders]
        : undefined,
      serviceOrigin: options?.serviceOrigin,
      ...options?.services?.['*'],
    },
  };
}

export function mergeServiceServerRemotes(
  defaults: ServiceRemote[] = [],
  overrides: ServiceRemote[] = [],
): ServiceRemote[] {
  const keys = new Set(
    overrides.flatMap(remote =>
      remote.alias ? [remote.name, remote.alias] : [remote.name],
    ),
  );
  return [
    ...overrides,
    ...defaults.filter(
      remote =>
        !keys.has(remote.name) && (!remote.alias || !keys.has(remote.alias)),
    ),
  ];
}
