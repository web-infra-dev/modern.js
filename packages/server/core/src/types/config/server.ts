import type { SSRMode } from '@modern-js/types';
import type { WatchOptions } from '@modern-js/utils';

type Route =
  | string
  | string[]
  | {
      route?: string | string[];
      disableSpa?: boolean;
      resHeaders?: Record<string, unknown>;
    };
export type Routes = Record<string, Route>;

export type SSR =
  | boolean
  | {
      forceCSR?: boolean;
      mode?: SSRMode;
      inlineScript?: boolean;
      unsafeHeaders?: string[];
      loaderFailureMode?: 'clientRender' | 'errorBoundary';
      /**
       * String SSR only. After all loaders return, the server waits up to this many
       * additional milliseconds for deferred promises before rendering. This is not a
       * total SSR time budget. Loader execution time is excluded, and this option does
       * not limit or cancel loader execution.
       *
       * Timing: all loaders return -> deferred-data wait (up to this timeout) -> render
       * and send HTML. TTFB can therefore include up to this timeout on top of loader,
       * rendering, and other server time.
       *
       * Loaders may return an object whose values are promises (deferred data). Values
       * that resolve in time are rendered and serialized as usual. Values still pending
       * or rejected are fetched again by the browser for their route, so only the
       * `<Await>` regions that use them render later.
       *
       * When omitted (or not a non-negative number) the server does not wait and keeps
       * the previous string SSR behavior. A development warning points at the option.
       */
      deferredDataTimeout?: number;
    };

export type SSRByEntries = Record<string, SSR>;

export type CompressEncoding = 'br' | 'gzip';

export type CompressOptions = {
  /**
   * @description files smaller than this size (in bytes) are not compressed
   * @default 1024
   */
  threshold?: number;
  /**
   * @description supported encodings, in order of server preference
   * @default ['br', 'gzip']
   */
  encodings?: CompressEncoding[];
};

export type StaticCacheControlOptions = {
  /**
   * @description `Cache-Control` of build assets with a content hash in the file name
   * @default 'public, max-age=31536000, immutable'
   */
  hashed?: string;
  /**
   * @description `Cache-Control` of other static files, such as files in `config/public` and `config/upload`
   * @default 'no-cache'
   */
  unhashed?: string;
};

export interface ServerUserConfig {
  publicDir?: string | string[];
  routes?: Routes;
  /**
   * Experimenal, it is not recommended to use it now
   */
  ssrByRouteIds?: string[];
  publicRoutes?: Record<string, string>;
  ssr?: SSR;
  ssrByEntries?: SSRByEntries;
  rsc?: boolean;
  baseUrl?: string | string[];
  port?: number;
  watchOptions?: WatchOptions;
  compiler?: 'typescript';
  /**
   * @description use json script tag instead of inline script
   * @default false
   */
  useJsonScript?: boolean;
  logger?:
    | boolean
    | {
        /** Additional request header names to omit from server and SSR error logs. */
        redactHeaders?: string[];
        [key: string]: unknown;
      };
  /**
   * @description compress static files served by the production server with brotli or gzip
   * @default true for the Node.js production server
   */
  compress?: boolean | CompressOptions;
  /**
   * @description set `Cache-Control` for static files served by the production server
   * @default true
   */
  staticCacheControl?: boolean | StaticCacheControlOptions;
  /**
   * @description disable hook middleware for performance
   * @default false
   */
  disableHook?: boolean;
  /**
   * Path to the tsconfig used by all server-side TypeScript stages:
   * BFF/api compile, custom server compile, dev-time require hooks,
   * and downstream runtimes.
   *
   * @default <appDirectory>/tsconfig.json
   */
  tsconfigPath?: string;
}

export type ServerNormalizedConfig = ServerUserConfig;
