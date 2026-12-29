import type { BuilderConfig } from '@modern-js/builder';
import type {
  StagedRenderingCheckConfig,
  StagedRenderingConfig,
  StagedRenderingUserConfig,
} from '../../builder/shared/resourceStages/config';
import type { UnwrapBuilderConfig } from '../utils';

export type {
  StagedRenderingCheckConfig,
  StagedRenderingConfig,
  StagedRenderingUserConfig,
};

export type PerformanceUserConfig = UnwrapBuilderConfig<
  BuilderConfig,
  'performance'
> & {
  /**
   * Compile the `server` build environment (present in SSR and SSG apps) in a
   * worker process while the `client` environment is compiled in the main
   * process. Applies to production builds only. Not supported with RSC.
   * @experimental
   * @default false
   */
  parallelBuild?: boolean;
  /**
   * Enable unified staged rendering: staged prefetching, built-in zero-FOUC
   * selective CSS, route-scoped static dependency leak & boundary checks,
   * critical budget protection, and automatic per-entry early action capture.
   * Pass `true` for safe defaults, or an object to customize stages, budgets,
   * checks, and `eventReplay`.
   * @default false
   */
  stagedRendering?: boolean | StagedRenderingUserConfig;
};
