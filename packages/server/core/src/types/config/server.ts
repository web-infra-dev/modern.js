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
