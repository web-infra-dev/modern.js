import {
  getServiceUrl,
  type Manifest,
  type Stats,
} from '@module-federation/sdk';
import type { BridgeServiceCacheOptions } from '@module-federation/bridge-react/service-node';

export type ServiceProviderCorsOptions = boolean | string | string[];

/**
 * Standard Hono / Modern.js server context variable key for passing a
 * tenant / role / permission cache partition scope from pre-auth middleware
 * (such as `server/modern.server.ts`) to Service Provider handlers.
 */
export const MF_SERVICE_CACHE_SCOPE_KEY = 'mfServiceCacheScope' as const;

/**
 * Serializable outer HTTP header allowlist for `moduleFederation.serviceProvider.forwardHeaders`.
 * Supports case-insensitive exact header names (e.g. `'cookie'`, `'accept-language'`, `'x-tt-env'`)
 * and prefix wildcards ending with `'*'` (e.g. `'x-gw-*'`).
 */
export type ServiceProviderForwardHeaderPatterns = string[];

/**
 * Outer HTTP header allowlist accepted by programmatic Service Provider middleware APIs.
 */
export type ServiceProviderForwardHeaders =
  ServiceProviderForwardHeaderPatterns | ((name: string) => boolean);

export interface ServiceProviderOptions {
  /** Public HTTP origin. Development defaults to the actual Modern dev server. */
  origin?: string;
  /** Relative HTTP paths, keyed by expose (for example './App'). */
  paths?: Record<string, string>;
  /** Completed-render caching is disabled unless explicitly configured. */
  cache?: BridgeServiceCacheOptions;
  /**
   * Optional CORS policy for pure static CSR hosts opting into `direct: true`
   * (`true` for `*`, or a single origin / list of allowed HTTP(S) origins).
   * Disabled by default; same-origin server ingress is recommended when a Host server exists.
   */
  cors?: ServiceProviderCorsOptions;
  /**
   * Serializable allowlist of outer HTTP request headers to merge into `BridgeSSRRequest.headers`
   * when missing from the POST JSON body (`request.headers`). Supports case-insensitive exact
   * header names and prefix wildcards such as `'x-gw-*'`.
   * Disabled by default so sensitive outer headers are never implicitly forwarded.
   */
  forwardHeaders?: ServiceProviderForwardHeaderPatterns;
  /**
   * Prefer reading this producer's own SSR bundles directly from local `distDirectory`
   * instead of fetching them over HTTP/CDN.
   * @default true
   */
  localBundles?: boolean;
}

const VALID_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const MAX_FORWARD_HEADER_BODY_BYTES = 3 * 1024 * 1024;

function normalizeHeaderPattern(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw Error(
      `Service provider ${label} entries must be non-empty strings (header names or prefix wildcards such as "x-gw-*").`,
    );
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    throw Error(`Service provider ${label} entries must be non-empty strings.`);
  }
  if (normalized.includes('*')) {
    if (
      normalized === '*' ||
      !normalized.endsWith('*') ||
      normalized.indexOf('*') !== normalized.length - 1
    ) {
      throw Error(
        `Invalid Service provider ${label} pattern '${raw}'. Only prefix wildcards ending with '*' (such as 'x-gw-*') are supported.`,
      );
    }
    const prefix = normalized.slice(0, -1);
    if (!VALID_HEADER_TOKEN_RE.test(prefix)) {
      throw Error(`Invalid Service provider ${label} pattern '${raw}'.`);
    }
    return normalized;
  }
  if (!VALID_HEADER_TOKEN_RE.test(normalized)) {
    throw Error(`Invalid Service provider ${label} header name '${raw}'.`);
  }
  return normalized;
}

/** Validate and normalize serializable CLI `serviceProvider.forwardHeaders` patterns. */
export function normalizeServiceProviderForwardHeaders(
  patterns: unknown,
): string[] | undefined {
  if (patterns === undefined) return undefined;
  if (!Array.isArray(patterns)) {
    throw Error(
      'moduleFederation.serviceProvider.forwardHeaders must be a serializable string[] of header names or prefix wildcards (such as "x-gw-*").',
    );
  }
  return [
    ...new Set(
      patterns.map(pattern =>
        normalizeHeaderPattern(pattern, 'forwardHeaders'),
      ),
    ),
  ];
}

/** Validate and normalize serializable CLI `serviceProvider.cache.varyHeaders` patterns. */
export function normalizeServiceProviderCacheVaryHeaders(
  patterns: unknown,
): string[] | undefined {
  if (patterns === undefined) return undefined;
  if (!Array.isArray(patterns)) {
    throw Error(
      'moduleFederation.serviceProvider.cache.varyHeaders must be a serializable string[] of header names or prefix wildcards (such as "x-region-*").',
    );
  }
  return [
    ...new Set(
      patterns.map(pattern =>
        normalizeHeaderPattern(pattern, 'cache.varyHeaders'),
      ),
    ),
  ];
}

function positiveCacheInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw Error(
      `moduleFederation.serviceProvider.cache.${name} must be a positive safe integer.`,
    );
  }
  return value;
}

/** Validate and normalize serializable CLI `serviceProvider.cache` options. */
export function normalizeServiceProviderCacheOptions(
  cache: unknown,
): BridgeServiceCacheOptions | undefined {
  if (cache === undefined) return undefined;
  const proto =
    cache && typeof cache === 'object' ? Object.getPrototypeOf(cache) : null;
  if (
    !cache ||
    typeof cache !== 'object' ||
    Array.isArray(cache) ||
    (proto !== Object.prototype && proto !== null)
  ) {
    throw Error(
      'moduleFederation.serviceProvider.cache must be a plain configuration object.',
    );
  }
  const record = cache as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'function' || typeof value === 'symbol') {
      throw Error(
        `moduleFederation.serviceProvider.cache.${key} must be JSON-serializable.`,
      );
    }
  }
  const maxAgeMs = positiveCacheInteger(record.maxAgeMs, 'maxAgeMs');
  const maxEntries =
    record.maxEntries !== undefined
      ? positiveCacheInteger(record.maxEntries, 'maxEntries')
      : undefined;
  const maxBytes =
    record.maxBytes !== undefined
      ? positiveCacheInteger(record.maxBytes, 'maxBytes')
      : undefined;
  const maxEntryBytes =
    record.maxEntryBytes !== undefined
      ? positiveCacheInteger(record.maxEntryBytes, 'maxEntryBytes')
      : undefined;
  if (
    maxEntryBytes !== undefined &&
    maxBytes !== undefined &&
    maxEntryBytes > maxBytes
  ) {
    throw Error(
      'moduleFederation.serviceProvider.cache.maxEntryBytes must not exceed maxBytes.',
    );
  }
  const runtime = record.runtime;
  if (runtime !== undefined && runtime !== 'node' && runtime !== 'edge') {
    throw Error(
      'moduleFederation.serviceProvider.cache.runtime must be "node" or "edge".',
    );
  }
  const varyHeaders = normalizeServiceProviderCacheVaryHeaders(
    record.varyHeaders,
  );
  return {
    maxAgeMs,
    ...(maxEntries !== undefined ? { maxEntries } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(maxEntryBytes !== undefined ? { maxEntryBytes } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(varyHeaders !== undefined ? { varyHeaders } : {}),
  };
}

/** Compile a case-insensitive allowlist matcher for outer HTTP headers. */
export function createServiceProviderForwardHeaderMatcher(
  forwardHeaders?: ServiceProviderForwardHeaders,
): ((name: string) => boolean) | undefined {
  if (!forwardHeaders) return undefined;
  if (typeof forwardHeaders === 'function') {
    return (name: string) => Boolean(forwardHeaders(name.toLowerCase()));
  }
  const normalized = normalizeServiceProviderForwardHeaders(forwardHeaders);
  if (!normalized || !normalized.length) return undefined;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const pattern of normalized) {
    if (pattern.endsWith('*')) {
      prefixes.push(pattern.slice(0, -1));
    } else {
      exact.add(pattern);
    }
  }
  return (name: string) => {
    const lower = name.toLowerCase();
    return (
      exact.has(lower) || prefixes.some(prefix => lower.startsWith(prefix))
    );
  };
}

function concatUint8Arrays(
  chunks: Uint8Array[],
  totalSize: number,
): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(new ArrayBuffer(totalSize));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

/**
 * Merge allowlisted outer HTTP headers into the Service POST JSON body's `request.headers`
 * before handing the Request to `createBridgeServiceHandler`.
 *
 * Doing this before `createBridgeServiceHandler` guarantees that:
 * 1. Body-provided `request.headers` always take precedence (case-insensitive);
 * 2. `createBridgeServiceHandler`'s `cacheKey` (hashed from the serialized POST body)
 *    automatically isolates cache entries across differing forwarded outer headers;
 * 3. Requests with no matching outer headers (or non-POST requests) incur zero body I/O.
 */
export async function mergeForwardedHeadersIntoServiceRequest(
  request: Request,
  matcher?: (name: string) => boolean,
): Promise<Request> {
  if (!matcher || request.method !== 'POST' || !request.body) {
    return request;
  }
  const matchedOuter: Array<[string, string]> = [];
  request.headers.forEach((value, rawName) => {
    const lower = rawName.toLowerCase();
    if (matcher(lower)) {
      matchedOuter.push([lower, value]);
    }
  });
  if (!matchedOuter.length) {
    return request;
  }
  // Sort deterministically so cache keys do not depend on incoming header order.
  matchedOuter.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let exceededLimit = false;
  const abortRead = () => {
    void reader.cancel(request.signal.reason).catch(() => {});
  };
  request.signal.addEventListener('abort', abortRead, { once: true });
  try {
    request.signal.throwIfAborted();
    while (true) {
      const next = await reader.read();
      request.signal.throwIfAborted();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
      if (size > MAX_FORWARD_HEADER_BODY_BYTES) {
        exceededLimit = true;
        void reader.cancel().catch(() => {});
        break;
      }
    }
  } catch (reason) {
    void reader.cancel(reason).catch(() => {});
    throw reason;
  } finally {
    request.signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }

  const rawBytes = concatUint8Arrays(chunks, size);
  const rebuildRequest = (body: BodyInit, stripContentLength: boolean) => {
    const headers = new Headers(request.headers);
    if (stripContentLength) {
      headers.delete('content-length');
    }
    return new Request(request.url, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
    });
  };

  if (exceededLimit) {
    return rebuildRequest(rawBytes, false);
  }

  let parsed: unknown;
  try {
    const rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
    parsed = JSON.parse(rawText);
  } catch {
    // Preserve exact bytes so createBridgeServiceHandler returns its standard 400 (+ CORS).
    return rebuildRequest(rawBytes, false);
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !('request' in parsed)
  ) {
    return rebuildRequest(rawBytes, false);
  }

  const envelope = parsed as Record<string, unknown>;
  const serviceReq = envelope.request;
  if (
    !serviceReq ||
    typeof serviceReq !== 'object' ||
    Array.isArray(serviceReq)
  ) {
    return rebuildRequest(rawBytes, false);
  }

  const reqRecord = serviceReq as Record<string, unknown>;
  const existingHeaders = reqRecord.headers;
  if (
    existingHeaders !== undefined &&
    (!existingHeaders ||
      typeof existingHeaders !== 'object' ||
      Array.isArray(existingHeaders))
  ) {
    // Let createBridgeServiceHandler reject malformed headers with standard 400.
    return rebuildRequest(rawBytes, false);
  }

  const existingRecord = existingHeaders as Record<string, unknown> | undefined;
  const existingLowerKeys = new Set(
    Object.keys(existingRecord || {}).map(key => key.toLowerCase()),
  );
  const toAdd = matchedOuter.filter(([name]) => !existingLowerKeys.has(name));
  if (!toAdd.length) {
    return rebuildRequest(rawBytes, false);
  }

  const mergedHeaders: Record<string, unknown> = {
    ...(existingRecord || {}),
  };
  for (const [name, value] of toAdd) {
    mergedHeaders[name] = value;
  }

  const nextPayload = {
    ...envelope,
    request: {
      ...reqRecord,
      headers: mergedHeaders,
    },
  };
  return rebuildRequest(JSON.stringify(nextPayload), true);
}

export const SERVICE_PROVIDER_PATH = '_modern/mf/service/';

function exposePath(expose: { path?: string; name: string }): string {
  return expose.path ?? (expose.name === '.' ? '.' : `./${expose.name}`);
}

export function serviceProviderPath(expose: string): string {
  if (expose === '.' || expose === './') return `${SERVICE_PROVIDER_PATH}@root`;
  return `${SERVICE_PROVIDER_PATH}${encodeURIComponent(expose.replace(/^\.\//, ''))}`;
}

/** Every prefix is served. The first prefix is the canonical published URL. */
export function serviceProviderBasePaths(
  baseUrl?: string | string[],
): string[] {
  const values = Array.isArray(baseUrl) ? baseUrl : [baseUrl || '/'];
  if (!values.length) return ['/'];
  return [
    ...new Set(
      values.map(value => {
        if (!value.startsWith('/') || value.startsWith('//'))
          throw Error(
            'Service provider server.baseUrl must be an absolute URL path.',
          );
        const path = value.replace(/^\/+|\/+$/g, '');
        if (path) getServiceUrl('http://localhost/', path);
        return path ? `/${path}/` : '/';
      }),
    ),
  ];
}

export function serviceProviderOrigin(origin?: string): string {
  if (!origin)
    throw Error(
      'Service App requires moduleFederation.serviceProvider.origin in production.',
    );
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin)
    throw Error(
      'Service provider origin must be an HTTP or HTTPS origin without a path or credentials.',
    );
  return url.origin;
}

/** Called after Core detects isService, before the user's additionalData hook. */
export function addServiceProviderMetadata(
  stats: Stats,
  options: ServiceProviderOptions | undefined,
  baseUrl?: string | string[],
  developmentOrigin?: string,
): Stats {
  const services = stats.exposes.filter(expose => expose.isService);
  if (!services.length) return stats;
  const origin = serviceProviderOrigin(options?.origin || developmentOrigin);
  const paths = serviceProviderBasePaths(baseUrl);
  stats.metaData.serviceBaseUrl = `${origin}${paths[0]}`;
  const configuredPaths = options?.paths || {};
  for (const key of Object.keys(configuredPaths)) {
    if (!services.some(expose => exposePath(expose) === key))
      throw Error(
        `Service provider path '${key}' does not name an isService expose.`,
      );
  }
  const seen = new Set<string>();
  for (const expose of services) {
    const key = exposePath(expose);
    const servicePath = configuredPaths[key] ?? serviceProviderPath(key);
    getServiceUrl(stats.metaData.serviceBaseUrl, servicePath);
    if (seen.has(servicePath))
      throw Error(`Duplicate Service provider path '${servicePath}'.`);
    seen.add(servicePath);
    expose.servicePath = servicePath;
  }
  return stats;
}

/** Routes use the emitted metadata, including deliberate additionalData edits. */
export function serviceProviderRoutes(manifest: Manifest, basePaths: string[]) {
  const baseUrl = manifest.metaData.serviceBaseUrl;
  const services = manifest.exposes.filter(expose => 'servicePath' in expose);
  if (!services.length) return [];
  for (const expose of services) getServiceUrl(baseUrl, expose.servicePath!);
  const publishedBase = new URL(baseUrl!);
  const prefixes = [
    ...new Set(
      [publishedBase.pathname, ...basePaths].map(prefix =>
        prefix.endsWith('/') ? prefix : `${prefix}/`,
      ),
    ),
  ];
  const routes = services.flatMap(expose => {
    const key = exposePath(expose);
    return prefixes.map(prefix => ({
      path: new URL(
        getServiceUrl(`${publishedBase.origin}${prefix}`, expose.servicePath!),
      ).pathname,
      expose: key,
      module:
        key === '.'
          ? manifest.name
          : `${manifest.name}/${key.replace(/^\.\//, '')}`,
    }));
  });
  const paths = new Set<string>();
  for (const route of routes) {
    if (paths.has(route.path))
      throw Error(`Duplicate Service provider route '${route.path}'.`);
    paths.add(route.path);
  }
  return routes;
}
