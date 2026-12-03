import { createContext, useContext } from 'react';
import type { DiscoveryService } from './types';

export const DiscoveryReactContext = createContext<
  DiscoveryService | undefined
>(undefined);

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
