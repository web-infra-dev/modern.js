import type { ReactElement } from 'react';
import { WithCallback } from '../browser/withCallback';
import { getBundleId, markInteractiveStage } from './bridge';
import { getResourceStageScheduler } from './scheduler';

/**
 * Start the scheduler with the runtime, when `performance.stagedRendering` is
 * configured. It takes the payloads of the HTML and of the framework runtime.
 */
export const startResourceStages = () => {
  getResourceStageScheduler(getBundleId());
};

/** The first commit of a client render is when the page becomes interactive. */
export const withInteractiveMark = (App: ReactElement) => (
  <WithCallback callback={markInteractiveStage}>{App}</WithCallback>
);
