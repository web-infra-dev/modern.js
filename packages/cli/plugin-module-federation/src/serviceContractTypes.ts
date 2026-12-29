/**
 * Structural Service App configuration types mirrored from `@module-federation/react/service`
 * so Modern.js config augmentations (`modern.config.ts` and `server/modern.server.ts`)
 * remain resolvable under all TypeScript `moduleResolution` modes (including Modern.js's
 * TS 5.x CommonJS server compilation mode `moduleResolution: "node"`).
 */

export interface BridgeServiceCacheOptions {
  /** Absolute lifetime of a completed render, measured from cache insertion. */
  maxAgeMs: number;
  /** Maximum number of completed renders retained. Defaults to 128 in Node, 64 in Edge isolates. */
  maxEntries?: number;
  /** Maximum retained transcript bytes. Defaults to 32 MiB in Node, 4 MiB in Edge isolates. */
  maxBytes?: number;
  /** Maximum bytes for one transcript. Defaults to min(1 MiB, maxBytes) in Node, min(512 KiB, maxBytes) in Edge isolates. */
  maxEntryBytes?: number;
  /** Explicit runtime budget preset; defaults to the active platform ('node' or 'edge'). */
  runtime?: 'node' | 'edge';
  /** Optional case-insensitive allowlist of `request.headers` names or prefix wildcards included in the render cache key. */
  varyHeaders?: readonly string[];
}

export type BridgeServiceCorsOptions = boolean | string | string[];

export interface BridgeServiceAuthorizeResult {
  /** Optional tenant / role / permission partition key mixed into the render cache key. */
  cacheScope?: string;
}

export type BridgeServiceAuthorizeOutcome =
  | void
  | Response
  | BridgeServiceAuthorizeResult;

export type BridgeMemoryRouteEntry =
  | string
  | {
      pathname?: string;
      search?: string;
      hash?: string;
      state?: unknown;
      key?: string;
    };

export interface BridgeMemoryRouteOptions {
  /** Single initial entry path (e.g. '/detail/42?tab=info#top'). */
  entryPath?: string;
  /** Full initial history stack for memory routing. */
  initialEntries?: BridgeMemoryRouteEntry[];
  /** Active index into `initialEntries` (defaults to the last entry). */
  initialIndex?: number;
  /** Initial location state attached to `entryPath` when `initialEntries` is omitted. */
  initialState?: unknown;
  /** Optional basename for the memory router (defaults to '/'). */
  basename?: string;
}

export interface BridgeServiceFetchRequest {
  instanceId: string;
  identifierPrefix: string;
  moduleName?: string;
  url: string;
  basename?: string;
  memoryRoute?: BridgeMemoryRouteOptions;
  props: Record<string, unknown>;
  headers?: Record<string, string>;
  nonce?: string;
  acceptMode?: 'html+flight' | 'flight';
  signal: AbortSignal;
  work?: { track<T>(promise: Promise<T>): Promise<T> };
}

export interface BridgeServiceFetchContext {
  id: string;
  remoteName: string;
  expose: string;
  url: string;
  request: BridgeServiceFetchRequest;
}

export type BridgeServiceFetchResolver = (
  context: BridgeServiceFetchContext,
) => typeof fetch | undefined | Promise<typeof fetch | undefined>;

export interface BridgeServicePolicy {
  timeoutMs?: number;
  direct?: boolean;
  credentials?: RequestCredentials;
  headers?: Record<string, string>;
  forwardHeaders?: string[];
  allowForwardHeaders?: string[];
  serviceOrigin?: string;
  serviceHeaders?: Record<string, string>;
  fetch?: typeof fetch;
  resolveFetch?: BridgeServiceFetchResolver;
}

export type BridgeServices = Record<string, BridgeServicePolicy>;

export interface BridgeServiceHandlerConfigFields {
  cache?: BridgeServiceCacheOptions;
  cors?: BridgeServiceCorsOptions;
  authorize?: (
    request: Request,
  ) => BridgeServiceAuthorizeOutcome | Promise<BridgeServiceAuthorizeOutcome>;
}

export interface BridgeServiceProxyConfigFields {
  publicOrigin?: string;
  trustedOrigins?: readonly string[];
  trustForwardedHeaders?: boolean;
  allowForwardHeaders?: readonly string[];
  serviceOrigin?: string;
  timeoutMs?: number;
}
