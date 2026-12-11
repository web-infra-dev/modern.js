import { merge } from '@modern-js/runtime-utils/merge';
import { createRequestContext } from '@modern-js/runtime-utils/node';
import { createStaticHandler } from '@modern-js/runtime-utils/router';
import {
  StaticRouterProvider,
  createStaticRouter,
} from '@modern-js/runtime-utils/router';
import {
  type RouteObject,
  createRoutesFromElements,
} from '@modern-js/runtime-utils/router';
import { time } from '@modern-js/runtime-utils/time';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';
import type React from 'react';
import { useContext } from 'react';
import type { RuntimePlugin } from '../../core';
import {
  InternalRuntimeContext,
  type ServerPayload,
  getGlobalEnableRsc,
  getGlobalLayoutApp,
  getGlobalRoutes,
} from '../../core/context';
import { setServerPayload } from '../../core/context/serverPayload/index.server';
import { SSRErrors, SSRTimings } from '../../core/server/tracer';
import DeferredDataScripts from './DeferredDataScripts.node';
import {
  findDeferredData,
  getDeferredDataTimeout,
  setDeferredPending,
  settleDeferredLoaderData,
} from './deferredData';
import {
  type RouterExtendsHooks,
  modifyRoutes as modifyRoutesHook,
  onBeforeCreateRoutes as onBeforeCreateRoutesHook,
} from './hooks';
import {
  RSCStaticRouter,
  createServerPayload,
  handleRSCRedirect,
  prepareRSCRoutes,
} from './rsc-router';
import {
  ActiveMemoryRouteContext,
  normalizeMemoryRouterConfig,
} from './memory';
import type { RouterConfig } from './types';
import { createRouteObjectsFromConfig, renderRoutes, urlJoin } from './utils';

function createRemixRequest(request: Request, overrideUrl?: string) {
  const method = 'GET';
  const { headers } = request;

  return new Request(overrideUrl ?? request.url, {
    method,
    headers,
    signal: request.signal,
  });
}

const warnedDeferredData = new Set<string>();

// Without `ssr.deferredDataTimeout` string SSR does not wait for promises in loader data:
// they reach the browser as empty objects. Point developers to the option.
const warnUnawaitedDeferredData = (loaderData: Record<string, unknown>) => {
  if (process.env.NODE_ENV === 'production') {
    return;
  }
  for (const { routeId, key } of findDeferredData(loaderData)) {
    const id = `${routeId}\0${key}`;
    if (warnedDeferredData.has(id)) {
      continue;
    }
    warnedDeferredData.add(id);
    console.warn(
      `[modern-js] "${key}" in the loader data of route "${routeId}" is a promise. String SSR does not wait for it and sends it to the browser as an empty object; set \`server.ssr.deferredDataTimeout\` to render it on the server and load it in the browser when it is late.`,
    );
  }
};

export const routerPlugin = (
  userConfig: Partial<RouterConfig> = {},
): RuntimePlugin<{
  extendHooks: RouterExtendsHooks;
}> => {
  return {
    name: '@modern-js/plugin-router',
    registryHooks: {
      modifyRoutes: modifyRoutesHook,
      onBeforeCreateRoutes: onBeforeCreateRoutesHook,
    },
    setup: api => {
      let finalRouteConfig: any = {};

      api.onBeforeRender(async (context, interrupt) => {
        const pluginConfig: Record<string, any> = api.getRuntimeConfig();
        const {
          basename = '',
          memory,
          routesConfig,
          createRoutes,
        } = merge(pluginConfig.router || {}, userConfig) as RouterConfig;
        finalRouteConfig = {
          routes: getGlobalRoutes(),
          globalApp: getGlobalLayoutApp(),
          ...routesConfig,
        };
        // can not get routes config, skip wrapping React Router.
        // e.g. App.tsx as the entrypoint
        if (!finalRouteConfig.routes && !createRoutes) {
          return;
        }

        const enableRsc = getGlobalEnableRsc();

        if (enableRsc) {
          await prepareRSCRoutes(finalRouteConfig.routes);
        }

        const {
          mode: ssrMode,
          nonce,
          loaderFailureMode = 'errorBoundary',
          deferredDataTimeout,
          baseUrl,
        } = context.ssrContext!;
        const defaultBasename =
          baseUrl === '/' ? urlJoin(baseUrl, basename) : baseUrl;
        const normalizedMemory = normalizeMemoryRouterConfig(
          context._internalMemoryRoute ?? memory,
          context.ssrContext!.request.raw.url,
          defaultBasename,
        );
        const _basename = normalizedMemory?.basename ?? defaultBasename;
        context._internalMemoryRouteState = normalizedMemory
          ? {
              enabled: true,
              initialEntries: normalizedMemory.initialEntries,
              initialIndex: normalizedMemory.initialIndex,
              basename: _basename,
            }
          : { enabled: false };

        const requestContext = createRequestContext(
          context.ssrContext?.loaderContext,
        );
        const hooks = api.getHooks();

        await hooks.onBeforeCreateRoutes.call(context);

        let routes: RouteObject[] = [];
        if (enableRsc) {
          routes =
            (createRoutes
              ? createRoutes()
              : createRouteObjectsFromConfig({
                  routesConfig: finalRouteConfig,
                })) || [];
        } else {
          routes = createRoutes
            ? createRoutes()
            : createRoutesFromElements(
                renderRoutes({
                  routesConfig: finalRouteConfig,
                  ssrMode,
                  props: {
                    nonce,
                  },
                }),
              );
        }

        routes = hooks.modifyRoutes.call(routes);

        const { query } = createStaticHandler(routes, {
          basename: _basename,
        });

        // We can't pass post request to query,due to post request would trigger react-router submit action.
        // But user maybe do not define action for page.
        const rawRequest = context.ssrContext!.request.raw;
        const remixRequest = createRemixRequest(
          rawRequest,
          normalizedMemory?.hasExplicitInitialEntry
            ? new URL(normalizedMemory.activePath, rawRequest.url).toString()
            : undefined,
        );

        const end = time();
        const routerContext = await query(remixRequest, {
          requestContext,
        });

        const cost = end();
        context.ssrContext?.onTiming?.(LOADER_REPORTER_NAME, cost);

        const isRSCNavigation =
          remixRequest.headers.get('x-rsc-tree') === 'true';
        if (routerContext instanceof Response) {
          // React Router would return a Response when redirects occur in loader.
          // Throw the Response to bail out and let the server handle it with an HTTP redirect
          if (enableRsc && isRSCNavigation) {
            return interrupt(
              handleRSCRedirect(
                routerContext.headers,
                _basename,
                routerContext.status,
              ),
            );
          } else {
            return interrupt(routerContext);
          }
        }

        // Now `throw new Response` or `throw new Error` is same, both will be caught by errorBoundary by default
        // If loaderFailureMode is 'clientRender', we will downgrade to csr, and the loader will be request in client again
        const errors = Object.values(
          (routerContext.errors || {}) as Record<string, Error>,
        );
        if (
          // TODO: if loaderFailureMode is not 'errroBoundary', error log will not be printed.
          errors.length > 0 &&
          loaderFailureMode === 'clientRender'
        ) {
          routerContext.statusCode = 200;
          throw errors[0];
        }
        const activeMemoryEntry =
          normalizedMemory?.initialEntries[normalizedMemory.initialIndex];
        if (
          activeMemoryEntry &&
          typeof activeMemoryEntry === 'object' &&
          'state' in activeMemoryEntry &&
          activeMemoryEntry.state !== undefined
        ) {
          routerContext.location = {
            ...routerContext.location,
            state: activeMemoryEntry.state,
          };
        }

        // String SSR sends the HTML in one piece: with `ssr.deferredDataTimeout`, wait for
        // deferred loader data within that time so it can be rendered, and let the browser
        // load what is still missing for its own region.
        if (ssrMode === 'string') {
          const loaderData = routerContext.loaderData as Record<
            string,
            unknown
          >;
          const timeout = getDeferredDataTimeout(deferredDataTimeout);
          if (timeout === undefined) {
            warnUnawaitedDeferredData(loaderData);
          } else if (findDeferredData(loaderData).length > 0) {
            const endWait = time();
            const { pending, rejected, timedOut } =
              await settleDeferredLoaderData(loaderData, timeout);
            const waited = endWait();
            const { onError, onTiming } = context.ssrContext!;
            onTiming?.(SSRTimings.DEFERRED_DATA, waited);
            if (timedOut.length > 0) {
              onTiming?.(SSRTimings.DEFERRED_DATA_TIMEOUT, waited);
            }
            for (const { routeId, key, error } of rejected) {
              onError?.(
                error,
                `${SSRErrors.DEFERRED_DATA_ERROR} (route "${routeId}", key "${key}")`,
              );
            }
            if (Object.keys(pending).length > 0) {
              setDeferredPending(routerContext, pending);
            }
          }
        }
        context.routerContext = routerContext;

        let payload: ServerPayload;
        if (enableRsc) {
          // In order to execute the client loader, refer to the ServerRouter implementation of react-router.
          if (isRSCNavigation) {
            for (const match of routerContext.matches) {
              if ((match.route as any).hasClientLoader) {
                delete routerContext.loaderData[match.route.id];
              }
            }
          }

          payload = createServerPayload(routerContext, routes);
          setServerPayload(payload);
        }

        // private api, pass to React Component in `wrapRoot`
        Object.defineProperty(context, 'routes', {
          get() {
            return routes;
          },
          enumerable: true,
        });
      });

      api.wrapRoot(App => {
        // can not get routes config, skip wrapping React Router.
        // e.g. App.tsx as the entrypoint
        if (!finalRouteConfig) {
          return App;
        }

        const getRouteApp = () => {
          const enableRsc = getGlobalEnableRsc();
          return (() => {
            const context = useContext(InternalRuntimeContext);
            const { routerContext, ssrContext, routes } = context;
            const { nonce, mode, useJsonScript } = ssrContext!;
            const { basename } = routerContext!;

            const remixRouter = createStaticRouter(routes!, routerContext!);
            const memoryState = context._internalMemoryRouteState ?? {
              enabled: false,
            };
            if (!enableRsc) {
              const routerWrapper = (
                <ActiveMemoryRouteContext.Provider value={memoryState}>
                  <StaticRouterProvider
                    router={remixRouter!}
                    context={routerContext!}
                    hydrate={false}
                  />

                  {mode === 'stream' && (
                    // ROUTER_DATA will inject in `packages/runtime/plugin-runtime/src/core/server/string/ssrData.ts` in string ssr
                    // So we can inject it only when streaming ssr
                    <DeferredDataScripts
                      nonce={nonce}
                      context={routerContext!}
                      useJsonScript={useJsonScript}
                    />
                  )}
                </ActiveMemoryRouteContext.Provider>
              );
              return App ? <App>{routerWrapper}</App> : routerWrapper;
            } else {
              return App ? (
                <App>
                  <RSCStaticRouter basename={basename} />
                </App>
              ) : (
                <RSCStaticRouter basename={basename} />
              );
            }
          }) as React.FC<any>;
        };

        return getRouteApp();
      });
    },
  };
};

export const modifyRoutes = () => {
  // empty
};
