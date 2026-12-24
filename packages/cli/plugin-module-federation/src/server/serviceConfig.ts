import type { BridgeServices } from '@module-federation/bridge-react/service-node';

import type { ServiceRemote } from '../serviceRemotes';

// SSR bundles can be publicly served. Only a runtime name crosses that boundary.
// Keep deployment credentials in process memory owned by the server bootstrap.
const key = Symbol.for('@modern-js/module-federation/private-services');
const registry: Map<string, BridgeServices> = ((globalThis as any)[key] ||=
  new Map<string, BridgeServices>());
const remotesKey = Symbol.for(
  '@modern-js/module-federation/private-service-remotes',
);
const remotesRegistry: Map<string, ServiceRemote[]> = ((globalThis as any)[
  remotesKey
] ||= new Map());
export function registerServiceConfig(
  name: string,
  services: BridgeServices,
  remotes?: ServiceRemote[],
) {
  registry.set(name, services);
  if (remotes) remotesRegistry.set(name, remotes);
  else remotesRegistry.delete(name);
}
export function getServiceRemotes(name: string): ServiceRemote[] | undefined {
  return remotesRegistry.get(name);
}
export function unregisterServiceConfig(ownerId: string) {
  registry.delete(ownerId);
  remotesRegistry.delete(ownerId);
}
export function hasServiceConfig(name: string): boolean {
  return registry.has(name);
}
export function getServiceConfig(name: string): BridgeServices {
  const services = registry.get(name);
  if (!services)
    throw new Error(
      `Service runtime '${name}' has no server configuration in this process. Register this runtime's Modern service server plugin before consuming a Service expose. Configuration from another runtime is not inherited.`,
    );
  return services;
}
