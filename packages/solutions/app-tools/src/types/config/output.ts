import type { BuilderConfig } from '@modern-js/builder';
import type { SSGConfig, SSGMultiEntryOptions } from '@modern-js/types';
import type { UnwrapBuilderConfig } from '../utils';

export type LockDistPathMode = 'warn' | 'strict' | 'off';

export interface OutputUserConfig extends UnwrapBuilderConfig<
  BuilderConfig,
  'output'
> {
  /**
   * Concurrency lock policy when CLI commands (`dev`, `start`, `build`,
   * `deploy`, `inspect`) write to `output.distPath` and `output.tempDir`.
   * - `'warn'` (default): log a structured warning on conflict without
   *   blocking or queueing.
   * - `'strict'`: fail fast on persistent conflicts and queue finite builds for up to
   *   30 minutes (override with MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS).
   * - `'off'`: disable the lock subsystem completely (zero disk IO).
   * @default 'warn'
   */
  lockDistPath?: LockDistPathMode;
  /**
   * Enable SSG for self-controlled routing or conventional routing.
   * @default false
   */
  ssg?: SSGConfig;
  /**
   * Specify SSG configuration by entries for multi-entry apps.
   * Takes precedence over `ssg` when provided.
   */
  ssgByEntries?: SSGMultiEntryOptions;
  /**
   * When using convention-based routing, the framework will split js and css based on the route to load on demand.
   * If your project does not want to split js and css based on routes, you can set this option to false.
   * @default true
   */
  splitRouteChunks?: boolean;
  /**
   * Used to control whether to inject convention-based routing information into the HTML.
   * @default true
   */
  enableInlineRouteManifests?: boolean;
  /**
   * Used to control whether to inject convention-based routing information into the HTML.
   * @default false
   */
  disableInlineRouteManifests?: boolean;
  /**
   * Specify the temporary directory for framework generated files.
   */
  tempDir?: string;
}

export type {
  SSGRouteOptions,
  SSGSingleEntryOptions,
  SSGMultiEntryOptions,
  SSGConfig,
} from '@modern-js/types';
