import type { BuilderConfig } from '@modern-js/builder';
import type { UnwrapBuilderConfig } from '../utils';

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
};
