import type { BuilderConfig } from '@modern-js/builder';
import type { ResourceStagesUserConfig } from '../../builder/shared/resourceStages/config';
import type { UnwrapBuilderConfig } from '../utils';

export type { ResourceStagesUserConfig };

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
   * Download `import()` chunks ahead of time by the stage they are needed in,
   * declared with `stagedImport` from `@modern-js/runtime/resources`. Off by
   * default: `true` enables it with the built-in stages, an object also
   * configures it. Without it a declaration is loaded like a plain `import()`.
   */
  resourceStages?: boolean | ResourceStagesUserConfig;
  /**
   * Capture explicit useEarlyAction intents on SSR/SSG pages before hydration.
   * Pass entries to limit the inline bootstrap to selected entry points.
   * @experimental
   * @default false
   */
  progressiveRendering?: boolean | { entries: string[] };
};
