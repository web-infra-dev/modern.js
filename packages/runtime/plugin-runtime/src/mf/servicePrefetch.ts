import * as bridgeBase from '@module-federation/bridge-react/base';

export interface BridgeServicePrefetchRequest {
  url?: string;
  basename?: string;
  memoryRoute?: {
    entryPath?: string;
    initialEntries?: Array<
      | string
      | {
          pathname: string;
          search?: string;
          hash?: string;
          state?: unknown;
        }
    >;
    initialIndex?: number;
    initialState?: unknown;
    basename?: string;
  };
  props?: Record<string, unknown>;
  headers?: Record<string, string>;
  nonce?: string;
  acceptMode?: 'html+flight' | 'flight';
}

export interface BridgeServicePrefetchOptions {
  url: string;
  moduleName: string;
  direct?: boolean;
  request?: BridgeServicePrefetchRequest;
  props?: Record<string, unknown>;
  basename?: string;
  memoryRoute?: BridgeServicePrefetchRequest['memoryRoute'];
  credentials?: RequestCredentials;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Short-lived unclaimed cache TTL in milliseconds. @default 15000 */
  ttlMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface BridgeServicePrefetchHandle {
  key: string;
  sessionId: string;
  session?: unknown;
  done: Promise<void>;
  abort(reason?: unknown): void;
}

type NativePrefetchFn = (
  options: BridgeServicePrefetchOptions,
) => BridgeServicePrefetchHandle;

type NativeClearPrefetchFn = (reason?: unknown) => void;

function buildFallbackIdentifierPrefix(instanceId: string): string {
  let hex = '';
  for (let i = 0; i < instanceId.length; i++) {
    const code = instanceId.charCodeAt(i);
    hex +=
      (code & 255).toString(16).padStart(2, '0') +
      (code >> 8).toString(16).padStart(2, '0');
  }
  return `mf-client-${hex}-`;
}

/**
 * Prefetch a Streaming Service App SSR response ahead of `<ReactRemote />` mount
 * (for example in `source.preEntry` or a route transition handler).
 */
export function prefetchBridgeService(
  options: BridgeServicePrefetchOptions,
): BridgeServicePrefetchHandle {
  const native = (
    bridgeBase as unknown as { prefetchBridgeService?: NativePrefetchFn }
  ).prefetchBridgeService;
  if (typeof native === 'function') {
    return native(options);
  }

  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return {
      key: '',
      sessionId: '',
      done: Promise.resolve(),
      abort() {},
    };
  }

  const win = window as Window & Record<string, any>;
  const endpoint = new URL(options.url, win.location.href);
  if (options.direct === false && endpoint.origin !== win.location.origin) {
    throw new Error('Browser Service ingress must be same-origin.');
  }
  const pageUrl = new URL(
    options.request?.url || win.location.href,
    win.location.href,
  ).href;
  const basename = options.request?.basename ?? options.basename;
  const memoryRoute = options.request?.memoryRoute ?? options.memoryRoute;
  const props = options.request?.props ?? options.props ?? {};
  const ttlMs =
    typeof options.ttlMs === 'number' && options.ttlMs > 0
      ? options.ttlMs
      : 15000;
  const seq = (win.__MF_BRIDGE_PREFETCH_SEQ__ =
    (win.__MF_BRIDGE_PREFETCH_SEQ__ || 0) + 1);
  const renderId = `mf-early-${seq}`;
  const identifierPrefix = buildFallbackIdentifierPrefix(renderId);
  const controller = new AbortController();

  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort(options.signal.reason);
    } else {
      options.signal.addEventListener(
        'abort',
        () => controller.abort(options.signal?.reason),
        { once: true },
      );
    }
  }

  const response = (options.fetch ?? fetch)(endpoint.href, {
    method: 'POST',
    ...(options.credentials !== undefined
      ? { credentials: options.credentials }
      : {}),
    headers: {
      ...options.headers,
      'content-type': 'application/json',
      accept: 'application/x-ndjson',
      'x-mf-bridge-buffer-bytes': '4194304',
    },
    redirect: 'manual',
    signal: controller.signal,
    body: JSON.stringify({
      protocol: 'module-federation/bridge-ssr/producer/v1',
      request: {
        instanceId: renderId,
        identifierPrefix,
        url: pageUrl,
        moduleName: options.moduleName,
        ...(basename !== undefined ? { basename } : {}),
        ...(memoryRoute !== undefined ? { memoryRoute } : {}),
        ...(options.request?.headers !== undefined
          ? { headers: options.request.headers }
          : {}),
        ...(options.request?.nonce !== undefined
          ? { nonce: options.request.nonce }
          : {}),
        ...(options.request?.acceptMode !== undefined
          ? { acceptMode: options.request.acceptMode }
          : {}),
        props,
      },
    }),
  });
  response.catch(() => {});

  const queue: any[] = (win.__MF_BRIDGE_PREFETCH__ ||= []);
  const record: any = {
    url: endpoint.href,
    moduleName: options.moduleName,
    direct: options.direct ?? endpoint.origin !== win.location.origin,
    timeoutMs: options.timeoutMs,
    credentials: options.credentials,
    headers: options.headers,
    ttlMs,
    createdAt: Date.now(),
    renderId,
    identifierPrefix,
    request: {
      url: pageUrl,
      basename,
      memoryRoute,
      headers: options.request?.headers,
      nonce: options.request?.nonce,
      acceptMode: options.request?.acceptMode,
      props,
    },
    controller,
    response,
  };
  record.timer = setTimeout(() => {
    const idx = queue.indexOf(record);
    if (idx !== -1) queue.splice(idx, 1);
    controller.abort();
  }, ttlMs);
  queue.push(record);

  return {
    key: `${endpoint.href}::${options.moduleName}::${pageUrl}`,
    sessionId: renderId,
    done: response.then(() => undefined),
    abort(reason) {
      clearTimeout(record.timer);
      const idx = queue.indexOf(record);
      if (idx !== -1) queue.splice(idx, 1);
      controller.abort(reason);
    },
  };
}

/** Abort and clear all unclaimed prefetched Service sessions. */
export function clearPrefetchedBridgeServices(reason?: unknown): void {
  const native = (
    bridgeBase as unknown as {
      clearPrefetchedBridgeServices?: NativeClearPrefetchFn;
    }
  ).clearPrefetchedBridgeServices;
  if (typeof native === 'function') {
    native(reason);
    return;
  }
  if (typeof window === 'undefined') return;
  const win = window as Window & Record<string, any>;
  const queue = win.__MF_BRIDGE_PREFETCH__;
  if (Array.isArray(queue)) {
    for (const record of queue.splice(0, queue.length)) {
      clearTimeout(record?.timer);
      record?.controller?.abort(reason);
    }
  }
}
