import React from 'react';
import {
  type ApplicationInstance,
  type ApplicationSnapshot,
  createApplication,
} from '../application';
import { normalizeMemoryRouterConfig } from '../router/runtime/memory';
import { createChildDiscoveryPlugin } from './discovery/plugin';
import { getActiveDiscoveryStore } from './discovery/registry';
import {
  applicationDefinition,
  applicationProps,
  applicationURL,
  extractMountMetadata,
} from './shared';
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

type Instance = {
  app: ApplicationInstance;
  basename: string | undefined;
  ready: Promise<void>;
  root: BridgeRoot;
};

const instances = new WeakMap<HTMLElement, Instance>();

function dispose(container: HTMLElement, instance: Instance) {
  if (instances.get(container) === instance) instances.delete(container);
  if (!instance.app.disposed) instance.app.destroy();
}

function containerElement(container?: HTMLElement | string): HTMLElement {
  const element =
    typeof container === 'string'
      ? document.getElementById(container)
      : container;
  if (!element) throw new Error('Modern Bridge requires a mount container.');
  return element;
}

function effectiveBasename(
  info: BridgeRenderInfo,
  hydration?: BridgeHydrateInfo,
): string {
  if (info.memoryRoute) {
    return (
      normalizeMemoryRouterConfig(info.memoryRoute, '/', info.basename)
        ?.basename || '/'
    );
  }
  return (
    info.basename ??
    (hydration?.snapshot as ApplicationSnapshot | undefined)?.basename ??
    '/'
  );
}

function discoveryMountOptions(
  info: BridgeRenderInfo,
  snapshot?: ApplicationSnapshot,
) {
  const meta = extractMountMetadata(info);
  const activeStore = meta.discoveryStore ?? getActiveDiscoveryStore();
  const binding =
    !meta.mountId && info.moduleName
      ? activeStore?.getMountBinding(
          info.moduleName,
          effectiveBasename(info, snapshot ? { snapshot } : undefined),
        )
      : undefined;
  const mountId = meta.mountId ?? binding?.mountId ?? snapshot?.mountId;
  if (!mountId) return {};
  return {
    mountId,
    consumer: meta.consumer ?? binding?.consumer ?? snapshot?.consumer,
    plugins: [createChildDiscoveryPlugin(mountId, activeStore)],
  };
}

function options(info: BridgeRenderInfo) {
  return {
    url: applicationURL(info, window.location.href),
    basename: effectiveBasename(info),
    memoryRoute: info.memoryRoute,
    ...('navigation' in info ? { navigation: info.navigation } : {}),
    identifierPrefix: info.rootOptions?.identifierPrefix,
    props: applicationProps(info),
    ...discoveryMountOptions(info),
    signal: info.signal,
    onRecoverableError: info.rootOptions?.onRecoverableError
      ? (error: unknown) =>
          info.rootOptions?.onRecoverableError?.(error, undefined)
      : undefined,
  };
}

function initialize(
  element: React.ReactElement,
  container: HTMLElement,
  info: BridgeRenderInfo,
  hydration?: BridgeHydrateInfo,
): Promise<BridgeRoot> {
  const app = createApplication(element, {
    definition: applicationDefinition(info),
  });
  const instance: Instance = {
    app,
    basename: effectiveBasename(info, hydration),
    ready: Promise.resolve(),
    root: {
      render(next) {
        if (!React.isValidElement(next))
          throw new Error('Modern Bridge requires a React element.');
        instance.ready = instance.ready
          .then(async () => {
            if (!instance.app.disposed) await app.update({ element: next });
          })
          .catch(error => {
            dispose(container, instance);
            info.rootOptions?.onRecoverableError?.(error, undefined);
          });
      },
      unmount() {
        dispose(container, instance);
      },
    },
  };
  instances.set(container, instance);
  const initializeApplication = (async () => {
    if (hydration) {
      if (!hydration.updates)
        throw new Error('Modern Bridge hydration requires a data stream');
      const snapshot = hydration.snapshot as ApplicationSnapshot;
      await app.hydrate(container, snapshot, {
        signal: info.signal,
        onRecoverableError: info.rootOptions?.onRecoverableError
          ? error => info.rootOptions?.onRecoverableError?.(error, undefined)
          : undefined,
        updates: hydration.updates,
        memoryRoute: info.memoryRoute,
        navigation: info.navigation,
        ...discoveryMountOptions(info, snapshot),
      });
    } else {
      await app.mount(container, options(info));
    }
    info.signal?.throwIfAborted();
  })();
  instance.ready = initializeApplication.catch(error => {
    dispose(container, instance);
    throw error;
  });
  return instance.ready.then(() => instance.root);
}

/** Mount or update one full Modern application in the producer's React root. */
export async function render(
  element: React.ReactElement,
  container?: HTMLElement | string,
  info: BridgeRenderInfo = {},
): Promise<BridgeRoot> {
  info.signal?.throwIfAborted();
  const dom = containerElement(container);
  const current = instances.get(dom);
  if (!current || current.app.disposed) return initialize(element, dom, info);
  if (
    ('basename' in info || 'memoryRoute' in info) &&
    effectiveBasename(info) !== current.basename
  ) {
    dispose(dom, current);
    return initialize(element, dom, info);
  }
  current.ready = current.ready
    .then(async () => {
      if (
        current.app.disposed ||
        instances.get(dom) !== current ||
        info.signal?.aborted
      )
        return;
      await current.app.update({
        element,
        props: applicationProps(info),
        ...('navigation' in info ? { navigation: info.navigation } : {}),
      });
    })
    .catch(error => {
      dispose(dom, current);
      throw error;
    });
  await current.ready;
  return current.root;
}

/** Restore this instance's router and loader data without using Host globals. */
export async function hydrate(
  element: React.ReactElement,
  container: HTMLElement,
  info: BridgeHydrateInfo,
): Promise<BridgeRoot> {
  info.signal?.throwIfAborted();
  const current = instances.get(container);
  if (current && !current.app.disposed)
    throw new Error('Bridge application is already mounted.');
  return initialize(element, container, info, info);
}

/** The MF build plugin selects mf/server for Node compilations. */
export async function renderStream(
  _element: React.ReactElement,
  _info: BridgeStreamInfo,
): Promise<BridgeStreamResult> {
  throw new Error('Modern Bridge renderStream requires the Node entry.');
}
