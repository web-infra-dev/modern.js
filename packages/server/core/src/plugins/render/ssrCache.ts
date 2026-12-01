import { createMemoryStorage } from '@modern-js/runtime-utils/storer';
import type {
  CacheControl,
  CacheOption,
  CacheOptionProvider,
  Container,
} from '@modern-js/types';
import type { NodeRequest } from '@modern-js/types/server';
import { X_RENDER_CACHE } from '../../constants';
import type {
  RequestHandler,
  RequestHandlerOptions,
} from '../../types/requestHandler';
import { createTransformStream, getPathname } from '../../utils';

interface CacheStruct {
  val: string;
  cursor: number;
}

const removeTailSlash = (s: string): string => s.replace(/\/+$/, '');
const ZERO_RENDER_LEVEL = /"renderLevel":0/;
const NO_SSR_CACHE = /<meta\s+[^>]*name=["']no-ssr-cache["'][^>]*>/i;
// String SSR left deferred loader data that was late to the browser (`ssr.deferredDataTimeout`):
// the page is missing data only for this request.
const DEFERRED_PENDING = /"deferredPending":\{/;

export type CacheStatus = 'hit' | 'stale' | 'expired' | 'miss';

const noop = () => {};

interface ProcessCacheOptions {
  request: Request;
  key: string;
  requestHandler: RequestHandler;
  requestHandlerOptions: RequestHandlerOptions;
  ttl: number;
  container: Container;
  cacheStatus?: CacheStatus;
  /**
   * Called once caching is done: with the HTML once it is stored, or with
   * `undefined` once it won't be. It may not be called if `processCache()`
   * rejects.
   */
  onSettled?: (html?: string) => void;
}

async function processCache({
  request,
  key,
  requestHandler,
  requestHandlerOptions,
  ttl,
  container,
  cacheStatus,
  onSettled,
}: ProcessCacheOptions) {
  const response = await requestHandler(request, requestHandlerOptions);
  const { onError } = requestHandlerOptions;

  // Do not cache responses with certain status codes
  const nonCacheableStatusCodes = [204, 305, 404, 405, 500, 501, 502, 503, 504];
  if (nonCacheableStatusCodes.includes(response.status)) {
    onSettled?.();
    return response;
  }

  const decoder: TextDecoder = new TextDecoder();

  if (response.body) {
    const stream = createTransformStream();

    const reader = response.body.getReader();
    const writer = stream.writable.getWriter();

    let html = '';
    let cancelled = false;
    const cancel = async (reason: unknown) => {
      cancelled = true;
      await reader.cancel(reason);
    };
    // A disconnected consumer may leave the producer waiting in reader.read().
    void writer.closed.catch(cancel).catch(() => {});
    const onAbort = () => {
      void Promise.allSettled([
        cancel(request.signal.reason),
        writer.abort(request.signal.reason),
      ]);
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();

    let stored: string | undefined;
    const pumping = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (cancelled) return;
          if (done) break;
          html += decoder.decode(value, { stream: true });
          // Read the render at its own pace, not the client's: the HTML is
          // kept whole for the cache anyway, and requests sharing this render
          // wait for the cache. Write failures reach `writer.closed`.
          writer.write(value).catch(noop);
        }
        html += decoder.decode();
        // Finish the response without waiting for the cache backend.
        writer.close().catch(noop);
        if (
          !cancelled &&
          !ZERO_RENDER_LEVEL.test(html) &&
          !NO_SSR_CACHE.test(html) &&
          !DEFERRED_PENDING.test(html)
        ) {
          const cache: CacheStruct = { val: html, cursor: Date.now() };
          try {
            await container.set(key, JSON.stringify(cache), { ttl });
            stored = html;
          } catch (error) {
            if (onError) onError(error, 'render-cache');
            else
              console.error(
                `[render-cache] set cache failed, key: ${key}`,
                error,
              );
          }
        }
      } catch (error) {
        await Promise.allSettled([cancel(error), writer.abort(error)]);
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        onSettled?.(stored);
      }
    })();
    void pumping.catch(() => {});

    cacheStatus && response.headers.set(X_RENDER_CACHE, cacheStatus);

    return new Response(stream.readable, {
      status: response.status,
      headers: response.headers,
    });
  }

  onSettled?.();
  return response;
}

/**
 * Concurrent requests of a key share its render in flight until this long
 * (ms) after the render started.
 */
const SINGLE_FLIGHT_TIMEOUT = 5_000;

/**
 * A render of a cache key in this process. Concurrent requests of the key
 * share it instead of rendering the same page again.
 */
interface Flight {
  /** `performance.now()` after which requests stop sharing the render. */
  deadline: number;
  /** Whether caching is done. */
  settled: boolean;
  /**
   * Resolves with the HTML that the render stored in the cache, or with
   * `undefined` if it stored nothing before the deadline.
   */
  wait: () => Promise<string | undefined>;
}

const flightsByContainer = new WeakMap<Container, Map<string, Flight>>();

function getFlights(container: Container) {
  let flights = flightsByContainer.get(container);
  if (!flights) {
    flights = new Map();
    flightsByContainer.set(container, flights);
  }
  return flights;
}

/** Returns the render of `key` in flight if requests can still share it. */
function getFlight(flights: Map<string, Flight>, key: string) {
  const flight = flights.get(key);
  return flight && performance.now() < flight.deadline ? flight : undefined;
}

/**
 * Registers a render of `key`, and returns the `onSettled` callback of its
 * `processCache()`, which may also be called to settle it with nothing.
 */
function startFlight(flights: Map<string, Flight>, key: string) {
  const now = performance.now();
  // Flights are kept in the order of their deadlines. Drop the expired ones,
  // such as renders that never finished, so they don't pile up.
  for (const [expiredKey, expired] of flights) {
    if (expired.deadline > now) break;
    flights.delete(expiredKey);
  }
  let resolve!: (html?: string) => void;
  const html = new Promise<string | undefined>(done => {
    resolve = done;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remove = () => {
    if (flights.get(key) === flight) flights.delete(key);
  };
  const flight: Flight = {
    deadline: now + SINGLE_FLIGHT_TIMEOUT,
    settled: false,
    wait: () => {
      timer ??= setTimeout(() => {
        resolve();
        remove();
      }, flight.deadline - performance.now());
      return html;
    },
  };
  flights.delete(key);
  flights.set(key, flight);
  return (stored?: string) => {
    if (flight.settled) return;
    flight.settled = true;
    resolve(stored);
    if (stored !== undefined || !timer) {
      clearTimeout(timer);
      remove();
    } else {
      // Requests waited in vain: keep the settled flight until its timer
      // removes it at the deadline, so the key is rendered right away and
      // requests of a page that is not cached don't wait for each other.
      // Nothing waits for that timer any more.
      timer.unref?.();
    }
  };
}

/**
 * Renders a page that is not cached once for concurrent requests: they wait
 * for the render of the key in flight and get the HTML it stored as a cache
 * hit, or render on their own if it stored nothing before the deadline.
 */
async function renderOnce(options: ProcessCacheOptions): Promise<Response> {
  // Only GET requests share renders: other methods may not get the same page.
  if (options.request.method !== 'GET') return processCache(options);
  const flights = getFlights(options.container);
  const flight = getFlight(flights, options.key);
  if (!flight) {
    const settle = startFlight(flights, options.key);
    try {
      return await processCache({ ...options, onSettled: settle });
    } catch (error) {
      settle();
      throw error;
    }
  }
  if (!flight.settled) {
    const html = await flight.wait();
    if (html !== undefined) {
      const cacheStatus: CacheStatus = 'hit';
      return new Response(html, {
        headers: {
          [X_RENDER_CACHE]: cacheStatus,
        },
      });
    }
    // The client left while waiting: don't render the page for nobody. 499
    // is nginx's "client closed request"; the response is never sent.
    if (options.request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
  }
  return processCache(options);
}

const CACHE_NAMESPACE = '__ssr__cache';

const storage = createMemoryStorage<string>(CACHE_NAMESPACE);

function computedKey(req: Request, cacheControl: CacheControl): string {
  const pathname = getPathname(req);
  const { customKey } = cacheControl;

  // we use `pathname.replace(/\/+$/, '')` to remove the '/' with end.
  // examples:
  // pathname1: '/api', pathname2: '/api/'
  // pathname1 as same as pathname2
  const defaultKey = pathname === '/' ? pathname : removeTailSlash(pathname);

  if (customKey) {
    if (typeof customKey === 'string') {
      return customKey;
    } else {
      return customKey(defaultKey);
    }
  } else {
    return defaultKey;
  }
}

type MaybeAsync<T> = Promise<T> | T;

/**
 * Check if a request should be processed through cache logic
 */
export function shouldUseCache(request: Request): boolean {
  const url = new URL(request.url);
  const hasRSCAction = request.headers.has('x-rsc-action');
  const hasRSCTree = request.headers.has('x-rsc-tree');
  const hasLoaderQuery = url.searchParams.has('__loader');

  // Skip cache for RSC requests or loader requests
  return !(hasRSCAction || hasRSCTree || hasLoaderQuery);
}

const cacheKeyRegExps = new Map<string, RegExp>();

function getCacheKeyRegExp(key: string): RegExp {
  let regExp = cacheKeyRegExps.get(key);
  if (!regExp) {
    regExp = new RegExp(key);
    cacheKeyRegExps.set(key, regExp);
  }
  return regExp;
}

export function matchCacheControl(
  cacheOption?: CacheOption,
  // TODO: remove nodeReq
  req?: NodeRequest,
): MaybeAsync<CacheControl | undefined | false> {
  if (!cacheOption || !req) {
    return undefined;
  } else if (isCacheControl(cacheOption)) {
    return cacheOption;
  } else if (isCacheOptionProvider(cacheOption)) {
    return cacheOption(req);
  } else {
    const url = req.url!;
    const options = Object.entries(cacheOption);

    for (const [key, option] of options) {
      if (key === '*' || getCacheKeyRegExp(key).test(url)) {
        if (typeof option === 'function') {
          return option(req);
        } else {
          return option;
        }
      }
    }

    return undefined;
  }

  function isCacheOptionProvider(
    option: CacheOption,
  ): option is CacheOptionProvider {
    return typeof option === 'function';
  }

  function isCacheControl(option: CacheOption): option is CacheControl {
    return typeof option === 'object' && option !== null && 'maxAge' in option;
  }
}

export interface GetCacheResultOptions {
  cacheControl: CacheControl;
  requestHandler: RequestHandler;
  requestHandlerOptions: RequestHandlerOptions;
  container?: Container;
}

export async function getCacheResult(
  request: Request,
  options: GetCacheResultOptions,
): Promise<Response> {
  const {
    cacheControl,
    container = storage,
    requestHandler,
    requestHandlerOptions,
  } = options;
  const { onError } = requestHandlerOptions;

  const key = computedKey(request, cacheControl);

  let value: string | undefined;
  try {
    value = await container.get(key);
  } catch {
    if (onError) {
      onError(`[render-cache] get cache failed, key: ${key}`);
    } else {
      console.error(`[render-cache] get cache failed, key: ${key}`);
    }
    value = undefined;
  }
  const { maxAge, staleWhileRevalidate } = cacheControl;
  const ttl = maxAge + staleWhileRevalidate;

  if (value) {
    // has cache
    const cache: CacheStruct = JSON.parse(value);
    const interval = Date.now() - cache.cursor;

    if (interval <= maxAge) {
      // the cache is validate
      const cacheStatus: CacheStatus = 'hit';
      return new Response(cache.val, {
        headers: {
          [X_RENDER_CACHE]: cacheStatus,
        },
      });
    } else if (interval <= staleWhileRevalidate + maxAge) {
      // the cache is stale while revalidate

      const flights = getFlights(container);
      const flight = getFlight(flights, key);
      // Revalidate once: a render of the key in flight refreshes the cache.
      if (!flight || flight.settled) {
        const settle = startFlight(flights, key);
        // we shouldn't await this promise.
        void processCache({
          key,
          request,
          requestHandler,
          requestHandlerOptions,
          ttl,
          container,
          onSettled: settle,
        })
          .then(async response => {
            // Consume the response so the cache can finish writing the stream.
            await response.text();
          })
          .catch(error => {
            settle();
            try {
              if (onError) onError(error, 'render-cache');
              else console.error('[render-cache] revalidation failed', error);
            } catch {
              // Error reporting must not reject an unawaited background task.
            }
          });
      }

      const cacheStatus: CacheStatus = 'stale';
      return new Response(cache.val, {
        headers: {
          [X_RENDER_CACHE]: cacheStatus,
        },
      });
    } else {
      // the cache is invalidate
      return renderOnce({
        key,
        request,
        requestHandler,
        requestHandlerOptions,
        ttl,
        container,
        cacheStatus: 'expired',
      });
    }
  } else {
    return renderOnce({
      key,
      request,
      requestHandler,
      requestHandlerOptions,
      ttl,
      container,
      cacheStatus: 'miss',
    });
  }
}
