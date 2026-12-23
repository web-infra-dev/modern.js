import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { getNodeInstanceLifecycle } from '@module-federation/node/lifecycle';

export interface SSRUpdateOwner {
  readonly id: string;
  readonly name: string;
  readonly instances: Set<any>;
  readonly serviceInstances: Set<any>;
  registrations?: any[];
  /** Deployment metadata only, so retained containers can be found after snapshots retire. */
  providerIdentities?: Map<string, { entry: string; buildVersion: string }>;
}

interface SSRUpdateOwnerContext {
  owner: SSRUpdateOwner;
  remoteLoad: boolean;
}

const key = Symbol.for('modern-js.mf.ssr.owners');
export const runtimeOwnerKey = Symbol.for('modern-js.mf.ssr.runtime-owner');

function protocol(): {
  context: AsyncLocalStorage<SSRUpdateOwnerContext>;
  owners: Map<string, SSRUpdateOwner>;
} {
  return ((globalThis as any)[key] ||= {
    context: new AsyncLocalStorage<SSRUpdateOwnerContext>(),
    owners: new Map<string, SSRUpdateOwner>(),
  });
}

export function createSSRUpdateOwner(name: string): SSRUpdateOwner {
  const owner: SSRUpdateOwner = {
    id: randomUUID(),
    name,
    instances: new Set(),
    serviceInstances: new Set(),
  };
  protocol().owners.set(owner.id, owner);
  return owner;
}

export function currentSSRUpdateOwner() {
  return protocol().context.getStore()?.owner;
}

export function isInsideSSRRemoteLoad() {
  return Boolean(protocol().context.getStore()?.remoteLoad);
}

export function getSSRUpdateOwner(id?: string) {
  return id ? protocol().owners.get(id) : currentSSRUpdateOwner();
}

export function runWithSSRUpdateOwner<T>(
  owner: SSRUpdateOwner,
  run: () => T,
): T {
  return protocol().context.run({ owner, remoteLoad: false }, run);
}

export function runWithSSRRemoteLoad<T>(run: () => T): T {
  const store = protocol().context.getStore();
  if (!store || store.remoteLoad) return run();
  return protocol().context.run({ owner: store.owner, remoteLoad: true }, run);
}

export function requireSSRNodeLifecycle(instance: any) {
  const lifecycle = getNodeInstanceLifecycle(instance);
  if (!lifecycle)
    throw new Error(
      `SSR instance ${instance.name || instance.options?.name || '<unknown>'} requires the Module Federation Node runtime plugin`,
    );
  return lifecycle;
}

export function bindSSRRuntime(
  owner: SSRUpdateOwner,
  instance: any,
  root = true,
) {
  const lifecycle = requireSSRNodeLifecycle(instance);
  if (lifecycle.closed)
    throw new Error(`Cannot bind closed SSR instance ${instance.name}`);
  const previous = instance[runtimeOwnerKey];
  if (previous && previous !== owner)
    throw new Error('MF runtime already belongs to another SSR application');
  Object.defineProperty(instance, runtimeOwnerKey, {
    value: owner,
    configurable: true,
  });
  if (root) owner.instances.add(instance);
}

export function releaseSSRUpdateOwner(owner: SSRUpdateOwner) {
  protocol().owners.delete(owner.id);
  owner.instances.clear();
  owner.serviceInstances.clear();
  owner.registrations = undefined;
  owner.providerIdentities = undefined;
}
