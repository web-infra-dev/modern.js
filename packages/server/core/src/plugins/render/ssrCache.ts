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
import { getPathname } from '../../utils';

/** A page in a custom container, stored as JSON. */
interface CacheStruct {
  val: string;
  cursor: number;
}

/** A cached page: its HTML, or the bytes it was rendered as. */
type CacheBody = string | Uint8Array<ArrayBuffer>;

interface CacheEntry {
  body: CacheBody;
  /** When the page was cached, from `Date.now()`. */
  cursor: number;
}

const CACHE_NAMESPACE = '__ssr__cache';

/**
 * The default storage keeps each page as one byte array: the cursor as a
 * float64, followed by the bytes of the page as they were rendered. A cache
 * hit sends them without parsing JSON or encoding the HTML again, and the
 * memory container sizes them by their byte length. Custom containers keep
 * the JSON of `CacheStruct`, which other processes may read.
 */
const storage = createMemoryStorage<Uint8Array<ArrayBuffer>>(CACHE_NAMESPACE);

const CURSOR_BYTES = 8;

type CacheContainer = Container | typeof storage;

function readEntry(container: CacheContainer, value: CacheBody): CacheEntry {
  // The default storage may also hold the JSON of an older version.
  if (container === storage && value instanceof Uint8Array) {
    return {
      body: value.subarray(CURSOR_BYTES),
      cursor: new DataView(value.buffer, value.byteOffset).getFloat64(0),
    };
  }
  const { val, cursor }: CacheStruct = JSON.parse(value as string);
  return { body: val, cursor };
}

const FIRST_SLAB_BYTES = 16 * 1024;

/**
 * Collects copies of the chunks of a render, as the client may transfer the
 * buffers it reads. The copies go into a few slabs of growing size: one array
 * per chunk costs much more for streams of many small chunks.
 */
function createByteCollector() {
  const full: Uint8Array[] = [];
  let slab = new Uint8Array(FIRST_SLAB_BYTES);
  let used = 0;
  return {
    push(chunk: Uint8Array) {
      let rest = chunk;
      while (rest.byteLength > slab.byteLength - used) {
        const room = slab.byteLength - used;
        slab.set(rest.subarray(0, room), used);
        full.push(slab);
        rest = rest.subarray(room);
        slab = new Uint8Array(Math.max(slab.byteLength * 2, rest.byteLength));
        used = 0;
      }
      slab.set(rest, used);
      used += rest.byteLength;
    },
    /** Returns `offset` zero bytes followed by the collected bytes. */
    toArray(offset: number) {
      let byteLength = offset + used;
      for (const bytes of full) byteLength += bytes.byteLength;
      const array = new Uint8Array(byteLength);
      for (const bytes of full) {
        array.set(bytes, offset);
        offset += bytes.byteLength;
      }
      array.set(slab.subarray(0, used), offset);
      return array;
    },
  };
}

type ByteCollector = ReturnType<typeof createByteCollector>;

/**
 * Returns a chunk of the render as a Uint8Array. Streams should only yield
 * those, but the cache used to decode and encode any BufferSource.
 */
function toUint8Array(chunk: BufferSource): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  // Decoding throws for anything else, as it used to.
  return chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;
}

/**
 * Stores a page, given its HTML and, for the default storage, its bytes.
 * Returns the body that cache hits send.
 */
async function writeEntry(
  container: CacheContainer,
  key: string,
  ttl: number,
  html: string,
  bytes: ByteCollector | undefined,
): Promise<CacheBody> {
  const cursor = Date.now();
  if (bytes) {
    const entry = bytes.toArray(CURSOR_BYTES);
    new DataView(entry.buffer).setFloat64(0, cursor);
    await storage.set(key, entry);
    return entry.subarray(CURSOR_BYTES);
  }
  const cache: CacheStruct = { val: html, cursor };
  await (container as Container).set(key, JSON.stringify(cache), { ttl });
  return html;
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
  container: CacheContainer;
  cacheStatus?: CacheStatus;
  /**
   * Called once caching is done: with the body that cache hits send once the
   * page is stored, or with `undefined` once it won't be. It may not be called
   * if `processCache()` rejects.
   */
  onSettled?: (body?: CacheBody) => void;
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
    // Pass the bytes of the render through as they are.
    const stream = new TransformStream<Uint8Array, Uint8Array>();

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

    // The default storage keeps the bytes of the page.
    const bytes = container === storage ? createByteCollector() : undefined;
    let stored: CacheBody | undefined;
    const pumping = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (cancelled) return;
          if (done) break;
          const chunk = toUint8Array(value);
          html += decoder.decode(chunk, { stream: true });
          bytes?.push(chunk);
          // Read the render at its own pace, not the client's: the HTML is
          // kept whole for the cache anyway, and requests sharing this render
          // wait for the cache. Write failures reach `writer.closed`.
          writer.write(chunk).catch(noop);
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
          try {
            stored = await writeEntry(container, key, ttl, html, bytes);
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
 * When single-flight is enabled, concurrent requests of a key share its render
 * in flight until this long (ms) after the render started by default.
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
   * Resolves with the body of the page that the render stored in the cache,
   * or with `undefined` if it stored nothing before the deadline.
   */
  wait: () => Promise<CacheBody | undefined>;
}

const flightsByContainer = new WeakMap<CacheContainer, Map<string, Flight>>();

function getFlights(container: CacheContainer) {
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
function startFlight(
  flights: Map<string, Flight>,
  key: string,
  timeout = SINGLE_FLIGHT_TIMEOUT,
) {
  const now = performance.now();
  // Drop expired flights, such as renders that never finished, so they don't
  // pile up. Deadlines are not ordered because routes can configure timeouts.
  for (const [flightKey, flight] of flights) {
    if (flight.deadline <= now) flights.delete(flightKey);
  }
  let resolve!: (body?: CacheBody) => void;
  const body = new Promise<CacheBody | undefined>(done => {
    resolve = done;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const remove = () => {
    if (flights.get(key) === flight) flights.delete(key);
  };
  const flight: Flight = {
    deadline: now + timeout,
    settled: false,
    wait: () => {
      timer ??= setTimeout(() => {
        resolve();
        remove();
      }, flight.deadline - performance.now());
      return body;
    },
  };
  flights.delete(key);
  flights.set(key, flight);
  return (stored?: CacheBody) => {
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
 * Handles a render that is not cached. By default, requests render and stream
 * independently. When single-flight is enabled, they wait for the render in
 * flight and get its cached body, or render on their own if it stores nothing
 * before the deadline.
 */
async function renderOnce(
  options: ProcessCacheOptions,
  singleFlight: CacheControl['singleFlight'],
): Promise<Response> {
  // Only GET requests can opt into sharing renders. Other methods, and GET
  // requests without an explicit singleFlight option, render independently.
  // The SWR branch always uses a flight to deduplicate background revalidation.
  if (options.request.method !== 'GET' || !singleFlight) {
    return processCache(options);
  }
  const timeout =
    typeof singleFlight === 'object'
      ? (singleFlight.timeout ?? SINGLE_FLIGHT_TIMEOUT)
      : SINGLE_FLIGHT_TIMEOUT;
  const flights = getFlights(options.container);
  const flight = getFlight(flights, options.key);
  if (!flight) {
    const settle = startFlight(flights, options.key, timeout);
    try {
      return await processCache({ ...options, onSettled: settle });
    } catch (error) {
      settle();
      throw error;
    }
  }
  if (!flight.settled) {
    const body = await flight.wait();
    if (body !== undefined) {
      const cacheStatus: CacheStatus = 'hit';
      return new Response(body, {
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

  let value: CacheBody | undefined;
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
    const cache = readEntry(container, value);
    const interval = Date.now() - cache.cursor;

    if (interval <= maxAge) {
      // the cache is validate
      const cacheStatus: CacheStatus = 'hit';
      return new Response(cache.body, {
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
      return new Response(cache.body, {
        headers: {
          [X_RENDER_CACHE]: cacheStatus,
        },
      });
    } else {
      // the cache is invalidate
      return renderOnce(
        {
          key,
          request,
          requestHandler,
          requestHandlerOptions,
          ttl,
          container,
          cacheStatus: 'expired',
        },
        cacheControl.singleFlight,
      );
    }
  } else {
    return renderOnce(
      {
        key,
        request,
        requestHandler,
        requestHandlerOptions,
        ttl,
        container,
        cacheStatus: 'miss',
      },
      cacheControl.singleFlight,
    );
  }
}
