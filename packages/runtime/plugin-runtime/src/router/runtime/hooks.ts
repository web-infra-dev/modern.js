import { type SyncHook, createSyncHook } from '@modern-js/plugin';
import type { RouteObject } from '@modern-js/runtime-utils/router';
import type { TRuntimeContext } from '../../core/context/runtime';

type TrackedSyncHook<Callback extends (...args: any[]) => any> =
  SyncHook<Callback> & {
    isTapped: () => boolean;
  };

// Calling a hook without taps is a no-op, so the server router plugin can
// reuse the routes it created for previous requests until a plugin taps it.
function createTrackedSyncHook<
  Callback extends (...args: any[]) => any,
>(): TrackedSyncHook<Callback> {
  const hook = createSyncHook<Callback>();
  let tapped = false;
  return {
    tap: cb => {
      tapped = true;
      hook.tap(cb);
    },
    call: hook.call,
    isTapped: () => tapped,
  };
}

// only for inhouse use
const modifyRoutes =
  createTrackedSyncHook<(routes: RouteObject[]) => RouteObject[]>();
const onBeforeCreateRoutes =
  createTrackedSyncHook<(context: TRuntimeContext) => void>();

export { modifyRoutes, onBeforeCreateRoutes };

export type RouterExtendsHooks = {
  modifyRoutes: typeof modifyRoutes;
  onBeforeCreateRoutes: typeof onBeforeCreateRoutes;
};
