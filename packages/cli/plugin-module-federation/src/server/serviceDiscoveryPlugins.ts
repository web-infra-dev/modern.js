import type { ModuleFederationRuntimePlugin } from '@module-federation/enhanced/runtime';

// Load user plugins outside scope selection. A loader need not honor cancellation,
// but its result must never reach selection after the request or generation ends.
export async function loadDiscoveryPlugins(
  source:
    | ModuleFederationRuntimePlugin[]
    | (() => Promise<ModuleFederationRuntimePlugin[]>)
    | undefined,
  signal: AbortSignal,
): Promise<ModuleFederationRuntimePlugin[] | undefined> {
  signal.throwIfAborted();
  if (typeof source !== 'function') return source;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return source();
      })
      .then(
        plugins => {
          signal.removeEventListener('abort', onAbort);
          resolve(plugins);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
  });
}
