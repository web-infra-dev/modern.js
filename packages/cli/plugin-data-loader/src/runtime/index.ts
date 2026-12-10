import { transformNestedRoutes } from '@modern-js/runtime-utils/browser';
import type { DeferredData } from '@modern-js/runtime-utils/browser';
import {
  createRequestContext,
  reporterCtx,
} from '@modern-js/runtime-utils/node';
import { storage } from '@modern-js/runtime-utils/node';
import {
  DEFERRED_SYMBOL,
  createStaticHandler,
  isRouteErrorResponse,
} from '@modern-js/runtime-utils/router';
import { matchEntry } from '@modern-js/runtime-utils/server';
import { time } from '@modern-js/runtime-utils/time';
import { parseHeaders } from '@modern-js/runtime-utils/universal/request';
import type { ServerLoaderBundle } from '@modern-js/server-core';
import { isPlainObject } from '@modern-js/utils/lodash';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';
import { CONTENT_TYPE_DEFERRED, LOADER_ID_PARAM } from '../common/constants';
import { errorResponseToJson, serializeError } from './errors';
import { createDeferredReadableStream } from './response';

const redirectStatusCodes = new Set([301, 302, 303, 307, 308]);
export function isRedirectResponse(status: number): boolean {
  return redirectStatusCodes.has(status);
}

export function isResponse(value: any): value is Response {
  return (
    value != null &&
    typeof value.status === 'number' &&
    typeof value.statusText === 'string' &&
    typeof value.headers === 'object' &&
    typeof value.body !== 'undefined'
  );
}

function convertModernRedirectResponse(headers: Headers, basename: string) {
  const newHeaders = new Headers(headers);
  let redirectUrl = headers.get('Location')!;

  // let client loader handle basename
  if (basename !== '/') {
    redirectUrl = redirectUrl.replace(basename, '');
  }
  newHeaders.set('X-Modernjs-Redirect', redirectUrl);
  newHeaders.delete('Location');

  return new Response(null, {
    status: 204,
    headers: newHeaders,
  });
}

export function hasFileExtension(pathname: string): boolean {
  const lastSegment = pathname.split('/').pop() || '';
  const dotIndex = lastSegment.lastIndexOf('.');

  if (dotIndex === -1) {
    return false;
  }

  const extension = lastSegment.substring(dotIndex).toLowerCase();
  return extension !== '.html';
}

type StaticHandler = ReturnType<typeof createStaticHandler>;

// The routes config is static per server bundle and basename is the urlPath of
// a server route, so the static handler can be reused by all requests. Loaders
// do not capture request state, they read it from their arguments
// (request, params, context) and the async local storage at call time.
const staticHandlerCache = new WeakMap<
  ServerLoaderBundle['routes'],
  Map<string, StaticHandler>
>();

function getStaticHandler(
  routesConfig: ServerLoaderBundle['routes'],
  basename: string,
): StaticHandler {
  // The dev server reloads the loader bundle after a rebuild, but Node keeps the
  // old bundle reachable (from the children of its parent module), so a cached
  // handler would be retained with every old bundle.
  if (process.env.NODE_ENV === 'development') {
    return createStaticHandler(transformNestedRoutes(routesConfig), {
      basename,
    });
  }

  let handlers = staticHandlerCache.get(routesConfig);
  if (!handlers) {
    handlers = new Map();
    staticHandlerCache.set(routesConfig, handlers);
  }
  let handler = handlers.get(basename);
  if (!handler) {
    const routes = transformNestedRoutes(routesConfig);
    handler = createStaticHandler(routes, { basename });
    handlers.set(basename, handler);
  }
  return handler;
}

function appendDynamicChildForLayout(
  routes: ReturnType<typeof transformNestedRoutes>,
  targetRouteId: string,
): { routes: ReturnType<typeof transformNestedRoutes>; matched: boolean } {
  let matched = false;
  const visit = (
    list: ReturnType<typeof transformNestedRoutes>,
  ): ReturnType<typeof transformNestedRoutes> =>
    list.map(route => {
      if (route.index) return route;
      const children = Array.isArray(route.children)
        ? visit(route.children)
        : undefined;
      if (route.id === targetRouteId && Array.isArray(children)) {
        matched = true;
        return {
          ...route,
          children: [
            ...children,
            { id: '__modern_dynamic_child__', path: '*' },
          ],
        };
      }
      return children ? { ...route, children } : route;
    });
  return { routes: visit(routes), matched };
}

export const handleRequest: ServerLoaderBundle['handleRequest'] = async ({
  request,
  serverRoutes,
  routes: routesConfig,
  context,
  onTiming,
}): Promise<Response | void> => {
  const url = new URL(request.url);
  const routeId = url.searchParams.get(LOADER_ID_PARAM) as string;

  // Check if pathname has file extension (excluding .html)
  // Reject requests like /three/user/profile.js but allow /three/user/profile
  if (hasFileExtension(url.pathname)) {
    return;
  }

  const entry = matchEntry(url.pathname, serverRoutes);
  // LOADER_ID_PARAM is the indicator for CSR data loader request.
  if (!routeId || !entry) {
    return;
  }

  const basename = entry.urlPath;
  const end = time();
  const { reporter, loaderContext, monitors } = context;
  const headersData = parseHeaders(request);
  const activeDeferreds = new Map<string, DeferredData>();

  return storage.run(
    {
      headers: headersData,
      monitors,
      request,
      activeDeferreds,
      work: context.work,
    },
    async () => {
      const { queryRoute } = getStaticHandler(routesConfig, basename);

      const requestContext = createRequestContext(loaderContext);
      // TODO: we may remove it or put it to other runtime plugins in next version
      requestContext.set(reporterCtx, reporter);

      let response;

      try {
        try {
          response = await queryRoute(request, {
            routeId,
            requestContext,
          });
        } catch (queryError) {
          // Allow layout loaders of a scoped MF producer app to resolve when a
          // host dynamically mounts a nested child application under that layout.
          // Ordinary non-MF apps keep strict 404 semantics on unmatched URLs.
          if (
            Boolean((routesConfig as any)?.__mfDynamicChildLayouts) &&
            isRouteErrorResponse(queryError) &&
            queryError.status === 404
          ) {
            const expanded = appendDynamicChildForLayout(
              transformNestedRoutes(routesConfig),
              routeId,
            );
            if (expanded.matched) {
              const fallbackHandler = createStaticHandler(expanded.routes, {
                basename,
              });
              response = await fallbackHandler.queryRoute(request, {
                routeId,
                requestContext,
              });
            } else {
              throw queryError;
            }
          } else {
            throw queryError;
          }
        }

        if (isResponse(response) && isRedirectResponse(response.status)) {
          response = convertModernRedirectResponse(
            response.headers as unknown as Headers,
            basename,
          );
        } else if (
          isPlainObject(response) &&
          (DEFERRED_SYMBOL in response || activeDeferreds.get(routeId))
        ) {
          let deferredData;
          if (DEFERRED_SYMBOL in response) {
            deferredData = response[DEFERRED_SYMBOL] as DeferredData;
          } else {
            deferredData = activeDeferreds.get(routeId)!;
          }
          const body = createDeferredReadableStream(
            // @ts-ignore
            deferredData,
            request.signal,
            context.work,
          );
          const init = deferredData.init || {};
          if (init.status && isRedirectResponse(init.status)) {
            if (!init.headers) {
              throw new Error('redirect response includes no headers');
            }
            response = convertModernRedirectResponse(
              new Headers(init.headers),
              basename,
            );
          } else {
            const headers = new Headers(init.headers);
            headers.set(
              'Content-Type',
              `${CONTENT_TYPE_DEFERRED}; charset=UTF-8`,
            );
            init.headers = headers;
            response = new Response(body, init);
          }
        } else {
          response = isResponse(response)
            ? response
            : new Response(JSON.stringify(response), {
                headers: {
                  'Content-Type': 'application/json; charset=utf-8',
                },
              });
        }
        const cost = end();
        // add response header for client know if the response is from modern server
        response.headers.set('X-Modernjs-Response', 'yes');
        onTiming?.(`${LOADER_REPORTER_NAME}-navigation`, cost);
      } catch (error) {
        if (isResponse(error)) {
          error.headers.set('X-Modernjs-Catch', 'yes');
          response = error;
        } else if (isRouteErrorResponse(error)) {
          response = errorResponseToJson(error);
        } else {
          const errorInstance =
            error instanceof Error || error instanceof DOMException
              ? error
              : new Error('Unexpected Server Error');

          // Handle errors uniformly using the application/json
          response = new Response(
            JSON.stringify(serializeError(errorInstance)),
            {
              status: 500,
              headers: {
                'X-Modernjs-Error': 'yes',
                'Content-Type': 'application/json',
              },
            },
          );
        }
      }

      return response as unknown as Response;
    },
  );
};
