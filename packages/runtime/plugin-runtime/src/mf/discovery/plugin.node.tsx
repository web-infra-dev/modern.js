import { serializeJson } from '@modern-js/runtime-utils/node';
import type { RouteObject } from '@modern-js/runtime-utils/router';
import type React from 'react';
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
import { type DiscoveryStore, createDiscoveryStore } from './store';
import {
  DISCOVERY_DATA_SCRIPT_ID,
  type DiscoveryRuntimePlugin,
  type DiscoveryRuntimePluginConfig,
} from './types';

export type { DiscoveryRuntimePlugin, DiscoveryRuntimePluginConfig };

function buildDiscoveryScriptTag(
  store: DiscoveryStore,
  nonce?: string,
  onEmitted?: (moduleInfo: Record<string, unknown> | undefined) => void,
): string {
  const serialized = store.dehydrate();
  if (!serialized) return '';
  if (onEmitted) {
    const rawInfo = serialized.moduleInfo;
    if (rawInfo && typeof rawInfo === 'object') {
      try {
        onEmitted(
          JSON.parse(JSON.stringify(rawInfo)) as Record<string, unknown>,
        );
      } catch {
        onEmitted({ ...(rawInfo as Record<string, unknown>) });
      }
    } else {
      onEmitted(undefined);
    }
  }
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
  return `<script id="${DISCOVERY_DATA_SCRIPT_ID}" type="application/json"${nonceAttr}>${serializeJson(serialized)}</script>`;
}

function attachServerDiscoveryBindings(
  api: any,
  options: {
    getStore: () => DiscoveryStore | undefined;
    getMountId: () => string;
    autoRoutes: boolean;
  },
) {
  let buildDynamicRoutes:
    ReturnType<typeof createServerDynamicRoutesBuilder> | undefined;

  api.modifyRoutes((routes: RouteObject[]) => {
    const activeStore = options.getStore();
    if (!activeStore) return routes;
    buildDynamicRoutes ||= createServerDynamicRoutesBuilder(activeStore);
    const mountId = options.getMountId();
    const dynamicRoutes = options.autoRoutes
      ? buildDynamicRoutes(activeStore.getRoutesForMount(mountId), mountId)
      : [];
    const merged = mergeDynamicRoutes(routes, dynamicRoutes);
    return injectDiscoveryIntoLoaders(merged, activeStore.service);
  });

  api.wrapRoot((App: React.ComponentType<any> | undefined) => {
    return function DiscoveryServerWrapper(props: Record<string, unknown>) {
      const content = App ? (
        <App {...props} />
      ) : (
        (props.children as React.ReactNode)
      );
      const activeStore = options.getStore();
      if (!activeStore) return content as React.ReactElement;
      return (
        <DiscoveryReactContext.Provider value={activeStore.service}>
          {content}
        </DiscoveryReactContext.Provider>
      );
    };
  });

  return {
    attachContext(activeStore: DiscoveryStore, context: any) {
      context.discovery = activeStore.service;
      if (context.ssrContext?.loaderContext instanceof Map) {
        context.ssrContext.loaderContext.set('discovery', activeStore.service);
      }
    },
  };
}

/** Node SSR runtime plugin registered when `moduleFederation.discovery` is enabled. */
export const mfDiscoveryPlugin = (
  config: DiscoveryRuntimePluginConfig = {},
): DiscoveryRuntimePlugin => ({
  name: '@modern-js/plugin-mf-discovery',
  post: ['@modern-js/plugin-router'],
  setup: api => {
    const autoRoutes = config.autoRoutes ?? true;
    let store: DiscoveryStore | undefined;
    let ownsStore = false;
    let boundMountId = 'root';
    let emittedDiscoveryModuleInfo: Record<string, unknown> | undefined;

    const recordEmittedDiscoveryModuleInfo = (
      info: Record<string, unknown> | undefined,
    ) => {
      emittedDiscoveryModuleInfo = info;
    };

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
        strictSid: config.strictSid,
        request: rawRequest,
        getLocation: () => ({
          pathname: parsedUrl.pathname,
          search: parsedUrl.search,
        }),
      });
      ownsStore = true;
      emittedDiscoveryModuleInfo = undefined;
      if (rawRequest && typeof rawRequest === 'object') {
        (rawRequest as unknown as Record<symbol, () => string[]>)[
          Symbol.for('modern-js.mf.ssr.discovery-keys')
        ] = () =>
          emittedDiscoveryModuleInfo
            ? Object.keys(emittedDiscoveryModuleInfo)
            : [];
        (
          rawRequest as unknown as Record<
            symbol,
            () => Record<string, unknown> | undefined
          >
        )[Symbol.for('modern-js.mf.ssr.discovery-snapshot')] = () =>
          emittedDiscoveryModuleInfo;
      }
      setActiveDiscoveryStore(store);
      return store;
    };

    const bindings = attachServerDiscoveryBindings(api, {
      getStore: () => store,
      getMountId: () => boundMountId,
      autoRoutes,
    });

    api.onBeforeRender(async (context: any) => {
      const activeStore = ensureStore(context);
      if (!activeStore) return;
      boundMountId = context.application?.mountId || 'root';
      bindings.attachContext(activeStore, context);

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
            const tag = buildDiscoveryScriptTag(
              activeStore,
              nonce,
              recordEmittedDiscoveryModuleInfo,
            );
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
          return buildDiscoveryScriptTag(
            store,
            nonce,
            recordEmittedDiscoveryModuleInfo,
          );
        },
      };
    });

    api.onDispose(() => {
      if (ownsStore && store) {
        store.dispose();
      }
      store = undefined;
      emittedDiscoveryModuleInfo = undefined;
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

      const bindings = attachServerDiscoveryBindings(api, {
        getStore: () => store,
        getMountId: () => mountId,
        autoRoutes: true,
      });

      api.onBeforeRender((context: any) => {
        bindings.attachContext(store, context);
      });
    },
  };
}
