import {
  type HydrateTarget,
  hydrateStage,
  resetStageRegistry,
} from '../core/progressive/registry';
import {
  type StageClientCode,
  type StageComponentLoader,
  type StageComponentOptions,
  type StageHydrateOn,
  type StagePrefetch,
  type StageRenderOn,
  __stageNoSSRServerComponent,
  __stageOmitClientComponent,
  __stageServerComponent,
  createStageComponent,
} from '../core/progressive/stageComponent';
import {
  type StagedImport,
  stagedImport,
} from '../core/resources/stagedImport';

export interface StageAPI {
  /**
   * Declare a progressively loaded and hydrated React component.
   * Transformed at build time into isomorphic Server/Client templates; falls
   * back to `React.lazy` + `<Stage>` / `<NoSSR>` when used without the macro.
   */
  component: typeof createStageComponent;
  /**
   * Declare staged prefetching for non-component dynamic imports (alias of
   * `stagedImport`).
   */
  import: StagedImport;
  /**
   * Imperatively wake a named stage boundary (or all dynamic boundaries with
   * `{ all: true }`). Skips `hydrateOn: 'never'` and `hydrateOn: false`.
   */
  hydrate: (target: HydrateTarget) => void;
}

/**
 * Unified stage API covering both module prefetching (`stage.import.*`),
 * progressive component splitting & hydration (`stage.component()`), and
 * imperative wakeup (`stage.hydrate()`).
 */
export const stage: StageAPI = {
  component: createStageComponent,
  import: stagedImport,
  hydrate: hydrateStage,
};

export { Stage, type StageProps } from '../core/progressive/Stage';
export { useEarlyAction } from '../core/progressive/useEarlyAction';
export type { ActionPhase, EarlyAction } from '../core/progressive/actions';
export type {
  HydrationTrigger,
  RenderTrigger,
} from '../core/progressive/schedule';
export { NoSSR } from '../core/server/react/nossr';
export {
  type StageDeclaration,
  type StagedImport,
  type StagedLoader,
  getResourceStageReport,
  onResourceStageReport,
  stagedImport,
} from '../core/resources/stagedImport';
export type {
  CustomStage,
  ElementStage,
  PageStage,
  ResourceStage,
  ResourceStageRecord,
  ResourceStageRegistry,
  ResourceStageReport,
} from '../core/resources/types';
export {
  type HydrateTarget,
  type StageClientCode,
  type StageComponentLoader,
  type StageComponentOptions,
  type StageHydrateOn,
  type StagePrefetch,
  type StageRenderOn,
  hydrateStage,
  resetStageRegistry,
  __stageServerComponent,
  __stageNoSSRServerComponent,
  __stageOmitClientComponent,
};
