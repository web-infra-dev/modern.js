import React from 'react';
import type { RouteObject } from '@modern-js/runtime-utils/router';
import { serializeJson } from '@modern-js/runtime-utils/node';
import { DiscoveryReactContext } from './context';
import {
  getActiveDiscoveryStore,
  runWithDiscoveryStore,
  setActiveDiscoveryStore,
} from './registry.node';
import { createServerDynamicRoutesBuilder } from './routes.node';
import {
  injectDiscoveryIntoLoaders,
  mergeDynamicRoutes,
} from './routes.shared';
import { createDiscoveryStore, type DiscoveryStore } from './store';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  type DiscoveryResolverModule,
  type DiscoverySnapshotOptions,
  type DiscoveryStrategy,
} from './types';

export interface DiscoveryRuntimePluginConfig {
  resolver?: DiscoveryResolverModule;
  autoRoutes?: boolean;
  strategy?: DiscoveryStrategy;
  snapshot?: DiscoverySnapshotOptions;
  idleTimeoutMs?: number;
  maxDepth?: number;
  timeoutMs?: number;
}

export interface DiscoveryRuntimePlugin {
  name: string;
  post?: string[];
  setup: (api: any) => void;
}

function buildDiscoveryScriptTag(
  store: DiscoveryStore,
  nonce?: string,
): string {
  const serialized = store.dehydrate();
  if (!serialized) return '';
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  return `<script id="${DISCOVERY_DATA_SCRIPT_ID}" type="application/json"${nonceAttr}>${serializeJson(serialized)}</script>`;
}

/** Node SSR runtime plugin registered when `moduleFederation.discovery` is enabled. */
export const mfDiscoveryPlugin = (
  config: DiscoveryRuntimePluginConfig = {},
): DiscoveryRuntimePlugin => ({
  name: '@modern-js/plugin-mf-discovery',
  post: ['@modern-js/plugin-router'],
  setup: api => {
    const autoRoutes = config.autoRoutes ?? true;
    let buildDynamicRoutes:
      ReturnType<typeof createServerDynamicRoutesBuilder> | undefined;
    let store: DiscoveryStore | undefined;
    let ownsStore = false;
    let boundMountId = 'root';

    const ensureStore = (context: any): DiscoveryStore | undefined => {
      if (store) return store;
      const isFragment = context.application?.output === 'fragment';
      if (isFragment) {
        const existing = getActiveDiscoveryStore();
        if (existing) {
          store = existing;
          return store;
        }
      }
      if (!config.resolver && !isFragment) {
        return undefined;
      }
      const rawRequest = context.ssrContext?.request?.raw as
        Request | undefined;
      const urlString =
        rawRequest?.url ||
        context.application?.initialUrl ||
        'http://localhost/';
      const parsedUrl = new URL(urlString, 'http://localhost');

      store = createDiscoveryStore({
        resolver: config.resolver,
        autoRoutes,
        strategy: config.strategy,
        snapshot: config.snapshot,
        idleTimeoutMs: config.idleTimeoutMs,
        isBrowser: false,
        rootBasename:
          context.application?.basename || context.ssrContext?.baseUrl || '/',
        maxDepth: config.maxDepth,
        timeoutMs: config.timeoutMs,
        request: rawRequest,
        getLocation: () => ({
          pathname: parsedUrl.pathname,
          search: parsedUrl.search,
        }),
      });
      ownsStore = true;
      setActiveDiscoveryStore(store);
      return store;
    };

    api.onBeforeRender(async (context: any) => {
      const activeStore = ensureStore(context);
      if (!activeStore) return;
      boundMountId = context.application?.mountId || 'root';
      context.discovery = activeStore.service;
      if (context.ssrContext?.loaderContext instanceof Map) {
        context.ssrContext.loaderContext.set('discovery', activeStore.service);
      }

      if (ownsStore) {
        await runWithDiscoveryStore(activeStore, () =>
          activeStore.discover({
            signal: context.ssrContext?.request?.raw?.signal,
          }),
        );
        // Inject hydration script for string SSR via htmlModifiers.
        if (context.ssrContext?.htmlModifiers) {
          const nonce = context.ssrContext.nonce;
          context.ssrContext.htmlModifiers.push((html: string) => {
            if (html.includes(`id="${DISCOVERY_DATA_SCRIPT_ID}"`)) {
              return html;
            }
            const tag = buildDiscoveryScriptTag(activeStore, nonce);
            if (!tag) return html;
            return html.includes('</head>')
              ? html.replace('</head>', `${tag}</head>`)
              : `${tag}${html}`;
          });
        }
      }
    });

    api.extendStreamSSR?.(() => {
      let nonce: string | undefined;
      return {
        init(params: { nonce?: string }) {
          nonce = params.nonce;
        },
        getBootstrapScripts() {
          if (!ownsStore || !store) return '';
          return buildDiscoveryScriptTag(store, nonce);
        },
      };
    });

    api.modifyRoutes((routes: RouteObject[]) => {
      if (!store) return routes;
      buildDynamicRoutes ||= createServerDynamicRoutesBuilder(store);
      const dynamicRoutes = autoRoutes
        ? buildDynamicRoutes(
            store.getRoutesForMount(boundMountId),
            boundMountId,
          )
        : [];
      const merged = mergeDynamicRoutes(routes, dynamicRoutes);
      return injectDiscoveryIntoLoaders(merged, store.service);
    });

    api.wrapRoot((App: React.ComponentType<any> | undefined) => {
      return function DiscoveryRootWrapper(props: Record<string, unknown>) {
        const content = App ? (
          <App {...props} />
        ) : (
          (props.children as React.ReactNode)
        );
        if (!store) return content as React.ReactElement;
        return (
          <DiscoveryReactContext.Provider value={store.service}>
            {content}
          </DiscoveryReactContext.Provider>
        );
      };
    });

    api.onDispose(() => {
      if (ownsStore && store) {
        store.dispose();
      }
      store = undefined;
    });
  },
});

/**
 * Lightweight child Bridge SSR runtime plugin attached automatically when a host
 * renders a child Modern application with a discovered `mountId`.
 */
export function createChildDiscoveryPlugin(
  mountId: string,
  explicitStore?: DiscoveryStore,
): DiscoveryRuntimePlugin {
  return {
    name: '@modern-js/plugin-mf-discovery-child',
    post: ['@modern-js/plugin-router'],
    setup: (api: any) => {
      const store = explicitStore ?? getActiveDiscoveryStore();
      if (!store) return;
      const buildDynamicRoutes = createServerDynamicRoutesBuilder(store);

      api.onBeforeRender((context: any) => {
        context.discovery = store.service;
        if (context.ssrContext?.loaderContext instanceof Map) {
          context.ssrContext.loaderContext.set('discovery', store.service);
        }
      });

      api.modifyRoutes((routes: RouteObject[]) => {
        const dynamicRoutes = buildDynamicRoutes(
          store.getRoutesForMount(mountId),
          mountId,
        );
        const merged = mergeDynamicRoutes(routes, dynamicRoutes);
        return injectDiscoveryIntoLoaders(merged, store.service);
      });

      api.wrapRoot((App: React.ComponentType<any> | undefined) => {
        return function ChildDiscoveryWrapper(props: Record<string, unknown>) {
          const content = App ? (
            <App {...props} />
          ) : (
            (props.children as React.ReactNode)
          );
          return (
            <DiscoveryReactContext.Provider value={store.service}>
              {content}
            </DiscoveryReactContext.Provider>
          );
        };
      });
    },
  };
}
