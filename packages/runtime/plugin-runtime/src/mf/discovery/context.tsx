import { type Context, createContext, useContext } from 'react';
import type { DiscoveryService } from './types';

const DISCOVERY_CONTEXT_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.react-context',
);

const globalStore = globalThis as Record<
  symbol,
  Context<DiscoveryService | undefined> | undefined
>;

export const DiscoveryReactContext: Context<DiscoveryService | undefined> =
  (globalStore[DISCOVERY_CONTEXT_SYMBOL] ??= createContext<
    DiscoveryService | undefined
  >(undefined));

/** Access the current application's dynamic discovery service inside components. */
export function useDiscovery(): DiscoveryService {
  const service = useContext(DiscoveryReactContext);
  if (!service) {
    throw new Error(
      'useDiscovery() requires moduleFederation.discovery to be enabled.',
    );
  }
  return service;
}
