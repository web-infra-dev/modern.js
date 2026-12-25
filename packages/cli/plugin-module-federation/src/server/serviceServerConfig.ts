import type { BridgeServiceProxyOptions } from '@module-federation/bridge-react/service';
import type {
  BridgeServiceHandlerOptions,
  BridgeServicePolicy,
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
  | 'timeoutMs'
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

function omitUndefined<T extends object>(record?: T): Partial<T> {
  if (!record) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) result[key] = value;
  }
  return result as Partial<T>;
}

function mergePolicyEntries(
  base?: BridgeServicePolicy,
  override?: BridgeServicePolicy,
): BridgeServicePolicy {
  const headers =
    base?.headers || override?.headers
      ? { ...base?.headers, ...override?.headers }
      : undefined;
  const serviceHeaders =
    base?.serviceHeaders || override?.serviceHeaders
      ? { ...base?.serviceHeaders, ...override?.serviceHeaders }
      : undefined;
  return {
    ...omitUndefined(base),
    ...omitUndefined(override),
    ...(headers !== undefined ? { headers } : {}),
    ...(serviceHeaders !== undefined ? { serviceHeaders } : {}),
  };
}

export function mergeBridgeServices(
  base: BridgeServices,
  override?: BridgeServices,
): BridgeServices {
  if (!override) return base;
  const merged: BridgeServices = { ...base };
  for (const [key, policy] of Object.entries(override)) {
    merged[key] = merged[key]
      ? mergePolicyEntries(merged[key], policy)
      : omitUndefined(policy);
  }
  return merged;
}

export function servicePolicies(
  options?: ServiceConsumerServerOptions,
): BridgeServices {
  const wildcardBase: BridgeServicePolicy = {
    ...(options?.allowForwardHeaders !== undefined
      ? { allowForwardHeaders: [...options.allowForwardHeaders] }
      : {}),
    ...(options?.serviceOrigin !== undefined
      ? { serviceOrigin: options.serviceOrigin }
      : {}),
    ...(options?.timeoutMs !== undefined
      ? { timeoutMs: options.timeoutMs }
      : {}),
  };
  const wildcard = mergePolicyEntries(wildcardBase, options?.services?.['*']);
  const result: BridgeServices = {};
  if (options?.services) {
    for (const [key, policy] of Object.entries(options.services)) {
      if (key === '*') continue;
      result[key] = omitUndefined(policy);
    }
  }
  if (Object.keys(wildcard).length > 0) {
    result['*'] = wildcard;
  }
  return result;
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
