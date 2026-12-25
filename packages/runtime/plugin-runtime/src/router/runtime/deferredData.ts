/**
 * Deferred loader data for string SSR.
 *
 * A loader may return an object whose values are promises. Stream SSR streams each value
 * when it settles. String SSR sends the whole HTML at once, so when `ssr.deferredDataTimeout`
 * is set the server waits up to that many ms for those promises before rendering:
 * - values that resolve in time are rendered and serialized like plain data,
 * - values still pending (or rejected) are left out of `_ROUTER_DATA` and listed in
 *   `deferredPending`; the server renders their `<Await>` fallback.
 * In the browser each listed value becomes a promise fed by one extra call to that route's
 * loader, so only the regions that use it render later. The rest of the page hydrates
 * with the server data, instead of the whole page falling back to client rendering.
 * Without the option string SSR does not wait for the promises, as before.
 */

/** Route id -> keys of its loader data that the browser has to load. */
export type DeferredPending = Record<string, string[]>;

const pendingByContext = new WeakMap<object, DeferredPending>();

/** Remember the pending keys of a static handler context until its data is serialized. */
export const setDeferredPending = (
  routerContext: object,
  pending: DeferredPending,
): void => {
  pendingByContext.set(routerContext, pending);
};

export const getDeferredPending = (
  routerContext: object,
): DeferredPending | undefined => pendingByContext.get(routerContext);

type LoaderData = Record<string, unknown>;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as PromiseLike<unknown>).then === 'function';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const PENDING = Symbol('pending');

/** The longest delay `setTimeout` supports; it fires at once for larger values and `Infinity`. */
const MAX_TIMEOUT = 2 ** 31 - 1;

/**
 * `ssr.deferredDataTimeout` as a delay in ms, or `undefined` when the server should not wait
 * for deferred data (the option is not set, or is not a non-negative number).
 */
export const getDeferredDataTimeout = (value: unknown): number | undefined =>
  typeof value === 'number' && value >= 0
    ? Math.min(value, MAX_TIMEOUT)
    : undefined;

export interface DeferredEntry {
  routeId: string;
  key: string;
}

/** The values of each route's loader data that are promises. */
export const findDeferredData = (
  loaderData: LoaderData,
): (DeferredEntry & { promise: PromiseLike<unknown> })[] => {
  const entries: (DeferredEntry & { promise: PromiseLike<unknown> })[] = [];
  for (const [routeId, data] of Object.entries(loaderData)) {
    if (!isPlainObject(data)) {
      continue;
    }
    for (const [key, value] of Object.entries(data)) {
      if (isThenable(value)) {
        entries.push({ routeId, key, promise: value });
      }
    }
  }
  return entries;
};

export interface SettledDeferredData {
  /** Keys the browser has to load, by route id: the rejected and the timed out values. */
  pending: DeferredPending;
  rejected: (DeferredEntry & { error: unknown })[];
  timedOut: DeferredEntry[];
}

/**
 * Wait for the promises in each route's loader data, at most `timeout` ms in total.
 * Settled values replace their promise in place.
 */
export const settleDeferredLoaderData = async (
  loaderData: LoaderData,
  timeout: number,
): Promise<SettledDeferredData> => {
  const result: SettledDeferredData = {
    pending: {},
    rejected: [],
    timedOut: [],
  };
  const entries = findDeferredData(loaderData);
  if (entries.length === 0) {
    return result;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof PENDING>(resolve => {
    timer = setTimeout(() => resolve(PENDING), Math.min(timeout, MAX_TIMEOUT));
  });
  const outcomes = await Promise.all(
    entries.map(({ promise }) =>
      Promise.race([
        Promise.resolve(promise).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        deadline,
      ]),
    ),
  );
  clearTimeout(timer);

  outcomes.forEach((outcome, index) => {
    const { routeId, key } = entries[index];
    if (outcome !== PENDING && outcome.ok) {
      (loaderData[routeId] as Record<string, unknown>)[key] = outcome.value;
      return;
    }
    (result.pending[routeId] ||= []).push(key);
    if (outcome === PENDING) {
      result.timedOut.push({ routeId, key });
    } else {
      result.rejected.push({ routeId, key, error: outcome.error });
    }
  });
  return result;
};

/** Copy of the loader data without the values that are listed as pending. */
export const omitDeferredPending = (
  loaderData: LoaderData,
  pending: DeferredPending,
): LoaderData => {
  const routeIds = Object.keys(pending);
  if (routeIds.length === 0) {
    return loaderData;
  }
  const result: LoaderData = { ...loaderData };
  for (const routeId of routeIds) {
    const data = result[routeId];
    if (!isPlainObject(data)) {
      continue;
    }
    const copy = { ...data };
    for (const key of pending[routeId]) {
      delete copy[key];
    }
    result[routeId] = copy;
  }
  return result;
};

interface RouteLike {
  id?: string;
  loader?: unknown;
  children?: RouteLike[];
}

type LoaderFn = (args: {
  request: Request;
  params: Record<string, string | undefined>;
  context?: unknown;
}) => unknown;

const findRoute = (routes: RouteLike[], id: string): RouteLike | undefined => {
  for (const route of routes) {
    if (route.id === id) {
      return route;
    }
    const child = route.children && findRoute(route.children, id);
    if (child) {
      return child;
    }
  }
  return undefined;
};

/**
 * Browser side: put a promise in the hydration data for every pending value. All values
 * of one route share one call to that route's loader (for `.data.ts` loaders this is the
 * usual request to the server).
 */
export const restoreDeferredPending = (
  loaderData: LoaderData,
  pending: DeferredPending | undefined,
  routes: RouteLike[],
  options: {
    url: string;
    params: (routeId: string) => Record<string, string | undefined>;
  },
): LoaderData => {
  if (!pending || Object.keys(pending).length === 0) {
    return loaderData;
  }
  const result: LoaderData = { ...loaderData };
  for (const [routeId, keys] of Object.entries(pending)) {
    const route = findRoute(routes, routeId);
    let request: Promise<Record<string, unknown>> | undefined;
    const load = () => {
      if (!request) {
        request = (async () => {
          if (typeof route?.loader !== 'function') {
            throw new Error(
              `[modern-js] deferred data of route "${routeId}" has no loader to load it in the browser`,
            );
          }
          const data = await (route.loader as LoaderFn)({
            request: new Request(options.url),
            params: options.params(routeId),
          });
          if (data instanceof Response) {
            throw new Error(
              `[modern-js] loader of route "${routeId}" returned a Response while loading deferred data`,
            );
          }
          return (data || {}) as Record<string, unknown>;
        })();
      }
      return request;
    };
    const current = result[routeId];
    const data = isPlainObject(current) ? { ...current } : {};
    for (const key of keys) {
      const promise = load().then(values => values[key]);
      // An unconsumed rejection must not surface as an unhandled error.
      promise.catch(() => undefined);
      data[key] = promise;
    }
    result[routeId] = data;
  }
  return result;
};

/**
 * Hydration reports a recoverable error (React error 419) for every Suspense boundary that
 * string SSR left at its fallback, including the regions of `deferredPending` values. In
 * production builds these errors carry no message, digest or component stack, so they can
 * not be traced to their boundary. The returned check therefore accepts up to one such error
 * per pending value as expected; any further one, and every other error, is not expected.
 */
export const createDeferredFallbackErrorCheck = (
  pending: DeferredPending | undefined,
): ((error: unknown) => boolean) => {
  let expected = pending
    ? Object.values(pending).reduce((count, keys) => count + keys.length, 0)
    : 0;
  return error => {
    if (expected === 0) {
      return false;
    }
    const message = String(
      (error as { message?: unknown } | undefined)?.message ?? error,
    );
    const isFallbackError =
      // production: "Minified React error #419; visit https://react.dev/errors/419 ..."
      /Minified React error #419\b/.test(message) ||
      // development: the server's reason, "... The server used "renderToString" which does
      // not support Suspense ...". Boundaries that errored on the server have other reasons.
      (message.includes('renderToString') && message.includes('Suspense'));
    if (!isFallbackError) {
      return false;
    }
    expected -= 1;
    return true;
  };
};
