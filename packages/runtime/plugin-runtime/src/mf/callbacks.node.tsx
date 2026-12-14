import type React from 'react';
import { renderApplication } from '../application/server';
import {
  applicationDefinition,
  applicationURL,
  extractMountMetadata,
} from './shared';
import { createChildDiscoveryPlugin } from './discovery/plugin.node';
import { getActiveDiscoveryStore } from './discovery/registry.node';
import type {
  BridgeHydrateInfo,
  BridgeRenderInfo,
  BridgeRoot,
  BridgeStreamInfo,
  BridgeStreamResult,
} from './types';

export type {
  BridgeHydrateInfo,
  BridgeRenderInfo,
  BridgeRoot,
  BridgeStreamInfo,
  BridgeStreamResult,
} from './types';

/** Run Modern's request hooks and loaders around the supplied application tree. */
export async function renderStream(
  element: React.ReactElement,
  info: BridgeStreamInfo,
): Promise<BridgeStreamResult> {
  const request = new Request(applicationURL(info, info.url), {
    headers: info.headers,
    signal: info.signal,
  });
  const extracted = extractMountMetadata(info.props);
  const activeStore = extracted.discoveryStore ?? getActiveDiscoveryStore();
  const binding =
    !extracted.mountId && info.moduleName
      ? activeStore?.getMountBinding(
          info.moduleName,
          info.memoryRoute ? '/' : info.basename,
        )
      : undefined;
  const mountId = extracted.mountId ?? binding?.mountId;
  const consumer = extracted.consumer ?? binding?.consumer;
  const discoveryStore = activeStore;
  const props = extracted.props;
  const result = await renderApplication(request, {
    element,
    definition: applicationDefinition(info),
    basename: info.memoryRoute ? '/' : info.basename,
    identifierPrefix: info.identifierPrefix,
    signal: info.signal,
    work: info.work,
    nonce: info.nonce,
    props,
    ...(mountId
      ? {
          mountId,
          consumer,
          plugins: [createChildDiscoveryPlugin(mountId, discoveryStore)],
        }
      : {}),
    memoryRoute: info.memoryRoute,
  });
  return {
    stream: result.stream,
    hydration: result.hydration,
    abort: result.cancel,
  };
}

export async function render(
  _element: React.ReactElement,
  _container?: HTMLElement | string,
  _info?: BridgeRenderInfo,
): Promise<BridgeRoot> {
  throw new Error('A Node Bridge application cannot mount into a DOM.');
}

export async function hydrate(
  _element: React.ReactElement,
  _container: HTMLElement,
  _info: BridgeHydrateInfo,
): Promise<BridgeRoot> {
  throw new Error('A Node Bridge application cannot hydrate a DOM.');
}
