import type { DiscoveryStore } from './store';

const BROWSER_STORE_SYMBOL = Symbol.for('modern-js.mf.discovery.browser-store');

export function setActiveDiscoveryStore(
  store: DiscoveryStore | undefined,
): void {
  (globalThis as Record<symbol, unknown>)[BROWSER_STORE_SYMBOL] = store;
}

export function getActiveDiscoveryStore(): DiscoveryStore | undefined {
  return (globalThis as Record<symbol, unknown>)[BROWSER_STORE_SYMBOL] as
    | DiscoveryStore
    | undefined;
}

export function runWithDiscoveryStore<T>(
  store: DiscoveryStore,
  fn: () => T,
): T {
  const previous = getActiveDiscoveryStore();
  setActiveDiscoveryStore(store);
  try {
    return fn();
  } finally {
    if (previous !== undefined && previous !== store) {
      setActiveDiscoveryStore(previous);
    }
  }
}
