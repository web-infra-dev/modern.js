import {
  type DataLoaderCallable,
  defineDataLoader,
} from '@module-federation/bridge-react/data-loader';

export {
  canonicalJson,
  defineDataLoader,
  type DataLoaderCallable,
  type DataLoaderExecuteContext,
  type DefineDataLoaderObjectOptions,
  type DefineDataLoaderOptions,
} from '@module-federation/bridge-react/data-loader';

const ROUTE_LOADER_WRAPPERS_SYMBOL = Symbol.for(
  '__modern_route_loader_wrappers__',
);

interface RouteLoaderArgsLike {
  params?: Record<string, string | undefined>;
  request?: { url?: string };
}

type RawRouteLoaderFn = (args: any) => any;

interface RouteLoaderCacheKey {
  pathname: string;
  params: Record<string, string>;
  search: string;
}

function getRouteLoaderWrappers(): WeakMap<
  RawRouteLoaderFn,
  DataLoaderCallable<RouteLoaderCacheKey, unknown>
> {
  const g = globalThis as unknown as Record<symbol, unknown>;
  let map = g[ROUTE_LOADER_WRAPPERS_SYMBOL] as
    | WeakMap<
        RawRouteLoaderFn,
        DataLoaderCallable<RouteLoaderCacheKey, unknown>
      >
    | undefined;
  if (!map) {
    map = new WeakMap();
    g[ROUTE_LOADER_WRAPPERS_SYMBOL] = map;
  }
  return map;
}

function normalizePathname(raw: string): string {
  const clean = raw.replace(/\/+$/, '');
  return clean || '/';
}

function normalizeRouteLoaderParams(
  args?: RouteLoaderArgsLike,
  fallbackUrl?: string,
): RouteLoaderCacheKey {
  const normalizedParams: Record<string, string> = {};
  if (args?.params) {
    for (const [k, v] of Object.entries(args.params)) {
      if (typeof v === 'string') normalizedParams[k] = v;
    }
  }
  let pathname = '/';
  let search = '';
  const rawUrl = args?.request?.url || fallbackUrl;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      pathname = normalizePathname(parsed.pathname || '/');
      search = parsed.search || '';
    } catch {
      pathname = '/';
      search = '';
    }
  } else if (typeof window !== 'undefined' && window.location) {
    pathname = normalizePathname(window.location.pathname || '/');
    search = window.location.search || '';
  }
  return { pathname, params: normalizedParams, search };
}

function getOrCreateRouteLoaderWrapper(
  loaderFn: RawRouteLoaderFn,
  ttlMs?: number,
): DataLoaderCallable<RouteLoaderCacheKey, unknown> {
  const wrappers = getRouteLoaderWrappers();
  let wrapped = wrappers.get(loaderFn);
  if (!wrapped) {
    let lastArgs: RouteLoaderArgsLike | undefined;
    wrapped = defineDataLoader(
      async (keyParams, ctx) => {
        const origin =
          typeof window !== 'undefined' && window.location?.origin
            ? window.location.origin
            : 'http://localhost';
        const rawUrl =
          ctx?.url ||
          lastArgs?.request?.url ||
          (typeof window !== 'undefined' && window.location?.href
            ? window.location.href
            : `${origin}/${keyParams.search}`);
        const request =
          typeof Request !== 'undefined' && lastArgs?.request instanceof Request
            ? lastArgs.request
            : new Request(new URL(rawUrl, origin).href, {
                signal: ctx?.signal,
              });
        return loaderFn({
          ...(lastArgs || {}),
          params: keyParams.params,
          request,
        });
      },
      ttlMs !== undefined ? { ttlMs } : undefined,
    );
    const originalConsume = wrapped;
    const bound = ((
      args?: RouteLoaderArgsLike,
      ctx?: { isPrefetch?: boolean; url?: string; signal?: AbortSignal },
    ) => {
      lastArgs = args;
      const keyParams = normalizeRouteLoaderParams(args, ctx?.url);
      return originalConsume(keyParams, ctx);
    }) as unknown as DataLoaderCallable<RouteLoaderCacheKey, unknown>;
    bound.load = bound;
    bound.prefetch = (args: any, ctx?: any) => {
      lastArgs = args;
      const keyParams = normalizeRouteLoaderParams(args, ctx?.url);
      return originalConsume.prefetch(keyParams, ctx);
    };
    bound.reload = (args: any, ctx?: any) => {
      lastArgs = args;
      const keyParams = normalizeRouteLoaderParams(args, ctx?.url);
      return originalConsume.reload(keyParams, ctx);
    };
    bound.clear = () => originalConsume.clear();
    wrappers.set(loaderFn, bound);
    wrapped = bound;
  }
  return wrapped;
}

/**
 * Prefetch a Modern.js conventional route `clientLoader` (`page.data.client.ts` /
 * `layout.data.client.ts`) by function reference so the Client Router consumes
 * the in-flight Promise once (Consume-Once) when the route mounts.
 */
export function prefetchRouteLoader(
  loaderFn: RawRouteLoaderFn,
  args?: RouteLoaderArgsLike,
  options?: { ttlMs?: number; url?: string },
): Promise<unknown> {
  const wrapped = getOrCreateRouteLoaderWrapper(loaderFn, options?.ttlMs);
  return wrapped.prefetch(args as any, { url: options?.url });
}

/**
 * Consume a previously prefetched Modern.js route `clientLoader` slot once, or
 * fall back to calling `loaderFn(args)` directly.
 */
export function consumeRouteLoader(
  loaderFn: RawRouteLoaderFn,
  args?: RouteLoaderArgsLike,
): Promise<unknown> {
  const wrappers = (globalThis as unknown as Record<symbol, unknown>)[
    ROUTE_LOADER_WRAPPERS_SYMBOL
  ] as WeakMap<RawRouteLoaderFn, (a: any) => Promise<unknown>> | undefined;
  const wrapped = wrappers?.get(loaderFn);
  if (wrapped) {
    return wrapped(args);
  }
  return Promise.resolve(loaderFn(args));
}
