import { loadableReady } from '@loadable/component';
import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';
import type React from 'react';
import { type Root, hydrateRoot as hydrateReactRoot } from 'react-dom/client';
import { RenderLevel } from '../constants';
import type { TRuntimeContext } from '../context/runtime';
import { wrapRuntimeContextProvider } from '../react/wrapper';
import { createDeferredFallbackErrorCheck } from '../../router/runtime/deferredData';
import { listen } from '../progressive/activation';
import { WithCallback } from './withCallback';
import { markInteractiveStage } from '../resources/bridge';

export async function hydrateWithReact(
  App: React.ReactElement,
  rootElement: HTMLElement,
) {
  // Before React installs its capture handlers, watch the streaming root for
  // gestures. Pending stages keep their own subscriptions on first commit.
  const release =
    !window._ROUTER_DATA?.deferredPending &&
    window._SSR_DATA?.mode === 'stream' &&
    rootElement.querySelector('[data-modern-interaction]')
      ? listen(rootElement)
      : undefined;
  const deferredPending = window._ROUTER_DATA?.deferredPending;
  if (!deferredPending) {
    const tree = release ? (
      <WithCallback callback={release}>{App}</WithCallback>
    ) : (
      App
    );
    try {
      return hydrateReactRoot(rootElement, tree, {
        identifierPrefix: SSR_HYDRATION_ID_PREFIX,
      });
    } catch (error) {
      release?.();
      throw error;
    }
  }
  // String SSR left the regions of deferred loader data that was not ready at their
  // fallback (`ssr.deferredDataTimeout`); they render here once their data arrives, so the
  // recoverable errors React reports for them are expected.
  const isExpected = createDeferredFallbackErrorCheck(deferredPending);
  return hydrateReactRoot(rootElement, App, {
    identifierPrefix: SSR_HYDRATION_ID_PREFIX,
    onRecoverableError: error => {
      if (isExpected(error)) {
        return;
      }
      // same as React's default
      if (typeof window.reportError === 'function') {
        window.reportError(error);
      } else {
        console.error(error);
      }
    },
  });
}

export function hydrateRoot(
  App: React.ReactElement,
  context: TRuntimeContext,
  ModernRender: (App: React.ReactElement) => Promise<HTMLElement | Root>,
  ModernHydrate: (App: React.ReactElement) => Promise<HTMLElement | Root>,
) {
  const hydrateContext: TRuntimeContext & { __hydration?: boolean } = {
    ...context,
    get routes() {
      return context.routes;
    },
    _hydration: true,
  };

  const callback = () => {
    // won't cause component re-render because context's reference identity doesn't change
    delete hydrateContext._hydration;
    if (process.env.MODERN_RESOURCE_STAGES) {
      // Hydration is committed, the page is interactive.
      markInteractiveStage();
    }
  };

  // if render level not exist, use client render
  const renderLevel =
    window?._SSR_DATA?.renderLevel || RenderLevel.CLIENT_RENDER;

  const renderMode = window?._SSR_DATA?.mode || 'string';

  if (renderMode === 'stream') {
    return streamSSRHydrate();
  }

  function streamSSRHydrate() {
    if (renderLevel === RenderLevel.SERVER_RENDER) {
      // callback: https://github.com/reactwg/react-18/discussions/5
      const SSRApp: React.FC = () => (
        <WithCallback callback={callback}>{App}</WithCallback>
      );
      return ModernHydrate(
        wrapRuntimeContextProvider(<SSRApp />, hydrateContext),
      );
    } else {
      return ModernRender(wrapRuntimeContextProvider(App, context));
    }
  }

  return stringSSRHydrate();

  function stringSSRHydrate() {
    // client render and server prefetch use same logic
    if (renderLevel === RenderLevel.CLIENT_RENDER) {
      return ModernRender(wrapRuntimeContextProvider(App, context));
    } else if (renderLevel === RenderLevel.SERVER_RENDER) {
      return new Promise<Root | HTMLElement>(resolve => {
        loadableReady(
          () => {
            // callback: https://github.com/reactwg/react-18/discussions/5
            const SSRApp: React.FC = () => (
              <WithCallback callback={callback}>{App}</WithCallback>
            );
            ModernHydrate(
              wrapRuntimeContextProvider(<SSRApp />, hydrateContext),
            ).then(root => {
              resolve(root);
            });
          },
          {
            chunkLoadingGlobal: process.env.MODERN_CHUNK_LOADING_GLOBAL,
          },
        );
      });
    } else {
      // unknown renderlevel or renderlevel is server prefetch.
      console.warn(`unknow render level: ${renderLevel}, execute render()`);
      return ModernRender(wrapRuntimeContextProvider(App, context));
    }
  }
}
