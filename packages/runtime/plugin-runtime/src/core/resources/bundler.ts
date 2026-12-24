import type { ChunkId } from './types';

/**
 * The application's bundler runtime. These names are defines replaced with
 * `__webpack_chunk_load__` and friends when this package is built; the
 * application's Rspack build then resolves those to its own runtime.
 */
declare const WEBPACK_CHUNK_LOAD:
  ((chunkId: ChunkId, ...args: unknown[]) => Promise<unknown>) | undefined;
declare const WEBPACK_SET_CHUNK_LOAD: (
  fn: (chunkId: ChunkId, ...args: unknown[]) => Promise<unknown>,
) => void;
declare const WEBPACK_GET_SCRIPT_FILENAME:
  ((chunkId: ChunkId) => string) | undefined;
declare const WEBPACK_PUBLIC_PATH: string | undefined;
declare const WEBPACK_NONCE: string | undefined;

export type ChunkLoad = (
  chunkId: ChunkId,
  ...args: unknown[]
) => Promise<unknown>;

export interface BundlerRuntime {
  /** Load a chunk (`import()` calls it). */
  load: ChunkLoad;
  setLoad: (fn: ChunkLoad) => void;
  /** Chunk id -> JS file name. */
  filename: (chunkId: ChunkId) => string;
  /** Read on each use: applications can change it at runtime (CDN switch). */
  publicPath: () => string;
}

/** The CSP nonce the bundler runtime puts on the tags it creates. */
export const getNonce = () => {
  try {
    return typeof WEBPACK_NONCE === 'string' ? WEBPACK_NONCE : undefined;
  } catch {
    return undefined;
  }
};

export const getBundlerRuntime = (): BundlerRuntime | undefined => {
  try {
    if (
      typeof WEBPACK_CHUNK_LOAD !== 'function' ||
      typeof WEBPACK_GET_SCRIPT_FILENAME !== 'function'
    ) {
      return undefined;
    }
    return {
      load: WEBPACK_CHUNK_LOAD,
      setLoad: WEBPACK_SET_CHUNK_LOAD,
      filename: WEBPACK_GET_SCRIPT_FILENAME,
      publicPath: () => {
        try {
          return typeof WEBPACK_PUBLIC_PATH === 'string'
            ? WEBPACK_PUBLIC_PATH
            : '';
        } catch {
          return '';
        }
      },
    };
  } catch {
    return undefined;
  }
};

/**
 * Whether the scheduler wraps the chunk loading of the bundle this module is
 * in. A page can run several bundles (micro-frontend sub-applications, Module
 * Federation remotes) while the scheduler belongs to the first one.
 */
export const isSchedulerRuntime = () => {
  try {
    return Boolean(
      typeof WEBPACK_CHUNK_LOAD === 'function' &&
      (WEBPACK_CHUNK_LOAD as { __rs?: true }).__rs,
    );
  } catch {
    return false;
  }
};
