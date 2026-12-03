import { getResourceStageScheduler } from './scheduler';
import { getBundleId } from './bridge';

/**
 * Start the scheduler with the runtime. Only called when
 * `performance.resourceStages` is configured; applications that only declare
 * with `stagedImport` start it with their first declaration. Until then the
 * payloads wait in the global, and `setResourceStageRoutes` preloads the
 * `critical` files of the matched routes itself.
 */
export const startResourceStages = () => {
  getResourceStageScheduler(getBundleId());
};
