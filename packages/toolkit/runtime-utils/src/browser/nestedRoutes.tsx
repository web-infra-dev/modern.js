import type { NestedRoute } from '@modern-js/types';
import { LOADER_REPORTER_NAME } from '@modern-js/utils/universal/constants';
/**
 * runtime utils for nested routes generating
 */
import type React from 'react';
import { type JSX, Suspense } from 'react';
import {
  type LoaderFunction,
  type LoaderFunctionArgs,
  Outlet,
  Route,
  type RouteProps,
  createRoutesFromElements,
} from 'react-router';
import { time } from '../time';
import { getAsyncLocalStorage } from '../universal/async_storage';
import {
  DeferredData,
  activeDeferreds as originalActiveDeferreds,
} from './deferreds';

const privateDefer = (data: any) => {
  return new DeferredData(data);
};

export const transformNestedRoutes = (routes: NestedRoute[]) => {
  const routeElements = [];
  for (const route of routes) {
    const routeElement = renderNestedRoute(route);
    routeElements.push(routeElement);
  }

  return createRoutesFromElements(routeElements);
};

type DeferredDataComponentType = (props?: {
  nonce?: string;
}) => JSX.Element | null;

export const renderNestedRoute = (
  nestedRoute: NestedRoute,
  options: {
    parent?: NestedRoute;
    streamShellModules?: Promise<void>[];
    DeferredDataComponent?: DeferredDataComponentType;
    props?: Record<string, any>;
  } = {},
) => {
  const { children, index, id, component, isRoot, lazyImport, config, handle } =
    nestedRoute;
  const Component = component as unknown as React.ComponentType<any>;
  const { parent, props = {} } = options;
  // An explicit loading UI is already a usable shell. Don't delay it for descendants.
  const shell = parent?.loading ? undefined : options.streamShellModules;
  let preload = lazyImport && (() => preloadRouteModule(lazyImport));

  const routeProps: Omit<RouteProps, 'children' | 'lazy'> = {
    caseSensitive: nestedRoute.caseSensitive,
    path: nestedRoute.path,
    id: nestedRoute.id,
    action: nestedRoute.action,
    hasErrorBoundary: nestedRoute.hasErrorBoundary,
    shouldRevalidate: nestedRoute.shouldRevalidate,
    handle: {
      ...handle,
      ...(typeof config === 'object' ? config?.handle : {}),
    },
    index: nestedRoute.index,
    element: nestedRoute.element,
    errorElement: nestedRoute.errorElement,
  };

  if (nestedRoute.error) {
    const errorElement = <nestedRoute.error />;
    routeProps.errorElement = errorElement;
  }

  let element;

  if (Component) {
    if (parent?.loading && lazyImport) {
      const Loading = parent.loading;
      if (isLoadableComponent(Component)) {
        element = <Component fallback={<Loading />} />;
      } else {
        element = (
          <Suspense fallback={<Loading />}>
            <Component />
          </Suspense>
        );
      }
    } else if (isLoadableComponent(Component) && lazyImport) {
      element = <Component />;
    } else if (isRoot) {
      element = <Component {...props} />;
    } else if (lazyImport) {
      let Content = Component;
      if (shell) {
        // Request-local: matched loaders start their module import alongside the data work.
        let Page = Component;
        preload = () => {
          shell.push(
            lazyImport().then(
              mod => {
                Page = mod.default;
              },
              () => {
                // Leave the original component to report import failures via the normal render path.
              },
            ),
          );
        };
        Content = () => <Page />;
      }
      element = (
        <Suspense fallback={null}>
          <Content />
        </Suspense>
      );
    } else {
      element = <Component />;
    }
  } else {
    // If the component is undefined, it means that the current component is a fake layout component,
    // and it should inherit the loading of the parent component to make the loading of the parent layout component take effect.
    // It also means when layout component is undefined, loading component in then same dir should not working.
    nestedRoute.loading = parent?.loading;
    // If the component is undefined, it must be a layout component.
    routeProps.element = <Outlet />;
  }

  if (element) {
    routeProps.element = element;
  }

  if (nestedRoute.loading) {
    routeProps.hydrateFallbackElement = <nestedRoute.loading />;
  }

  routeProps.loader = createLoader(nestedRoute, preload);
  const childElements = children?.map(childRoute => {
    return renderNestedRoute(childRoute, {
      parent: nestedRoute,
      streamShellModules: shell,
    });
  });

  const routeElement = index ? (
    <Route key={id} {...routeProps} index={true as const} />
  ) : (
    <Route key={id} {...routeProps} index={false as const}>
      {childElements}
    </Route>
  );

  return routeElement;
};

// Whether a loader result is an object literal. `createLoader` below registers
// such a result in `activeDeferreds`, and the data loader runtime uses the same
// check to decide whether to respond with deferred data.
export function isPlainObject(value: any): value is Record<string, any> {
  return (
    value != null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

// Loaders start downloading the route module early and do not wait for it.
// A failure here must not surface as an unhandled rejection: the component's
// own import retries the chunk and reports the real error to the route's
// error boundary.
function preloadRouteModule(lazyImport: () => Promise<unknown>) {
  lazyImport().catch(() => {});
}

function createLoader(
  route: NestedRoute,
  preload?: () => void,
): LoaderFunction {
  const { loader } = route;
  if (loader) {
    return async (args: LoaderFunctionArgs) => {
      preload?.();
      const end = time();
      const res = await loader(args);
      let activeDeferreds = null;
      if (typeof document === 'undefined') {
        activeDeferreds = (await getAsyncLocalStorage())?.useContext()
          ?.activeDeferreds as Map<string, DeferredData>;
      } else {
        activeDeferreds = originalActiveDeferreds;
      }
      if (isPlainObject(res)) {
        const deferredData = privateDefer(res);
        activeDeferreds.set(route.id!, deferredData);
      }

      const cost = end();
      if (typeof document === 'undefined') {
        const storage = await getAsyncLocalStorage();
        storage
          ?.useContext()
          .monitors?.timing(
            `${LOADER_REPORTER_NAME}-${route.id?.replace(/\//g, '_')}`,
            cost,
          );
      }
      return res;
    };
  } else {
    return () => {
      preload?.();
      return null;
    };
  }
}

function isLoadableComponent(component: React.ComponentType<any>) {
  return (
    component &&
    component.displayName === 'Loadable' &&
    (component as any).preload &&
    typeof (component as any).preload === 'function'
  );
}
