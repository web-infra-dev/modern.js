import { RESOURCE_STAGES } from '@modern-js/utils/universal/constants';
import { getNonce } from './bundler';
import { appendLink, isRequested } from './link';
import type { StagePayload } from './types';

/**
 * This application's bundle, set at build time. Payloads the runtime pushes
 * carry it, so on a page that runs several applications the scheduler only
 * takes the stages and routes of its own application.
 */
export const getBundleId = (): string | undefined => {
  try {
    return process.env.MODERN_RESOURCE_STAGES_ID || undefined;
  } catch {
    return undefined;
  }
};

/**
 * What the framework runtime tells the resource stage scheduler. It goes
 * through the global the HTML payloads use instead of importing the scheduler,
 * so applications that do not use resource stages do not bundle it. Nothing is
 * done when the page has no payload and no scheduler.
 *
 * The global is the array of the HTML payloads until the scheduler starts and
 * replaces it; both have `push`.
 */
const getGlobal = () =>
  typeof window === 'undefined'
    ? undefined
    : (
        window as unknown as Record<
          string,
          StagePayload[] | { push: (payload: StagePayload) => void } | undefined
        >
      )[RESOURCE_STAGES];

/** Whether the page has resource stage payloads or a running scheduler. */
export const hasResourceStages = () => Boolean(getGlobal());

/** The first commit or hydration is done; `interactive` unless it is manual. */
export const markInteractiveStage = () => {
  getGlobal()?.push({
    a: [
      'interactive',
      typeof performance !== 'undefined' ? Math.round(performance.now()) : 0,
    ],
    b: getBundleId(),
  });
};

/**
 * `critical` files of the matched routes on a client rendered page, when the
 * scheduler did not start yet. It starts with the first declaration, which
 * can be in the route's own lazy module: waiting for it would preload the
 * files when the page is about to load them anyway. The scheduler finds the
 * `<link>` tags when it starts and does not request the files again.
 */
const preloadRouteCritical = (payloads: StagePayload[], routeIds: string[]) => {
  const config = payloads.find(payload => payload.c)?.c;
  const bundleId = getBundleId();
  // The HTML lists were built for another application on the page.
  if (config?.b && bundleId && config.b !== bundleId) {
    return;
  }
  for (const payload of payloads) {
    for (const routeId of routeIds) {
      for (const files of Object.values(payload.r?.[routeId]?.p ?? {})) {
        for (const file of files) {
          if (!isRequested(file[0])) {
            appendLink(file, 'preload', config ?? {}, getNonce());
          }
        }
      }
    }
  }
};

/**
 * The matched routes after routing and after each client side navigation.
 * Client rendered entries pick the stage lists of these routes.
 */
export const setResourceStageRoutes = (routeIds: string[]) => {
  const global = getGlobal();
  if (Array.isArray(global)) {
    preloadRouteCritical(global, routeIds);
  }
  global?.push({ q: routeIds, b: getBundleId() });
};
