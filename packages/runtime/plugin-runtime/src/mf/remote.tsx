'use client';

import {
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
} from '@modern-js/runtime-utils/router';
import {
  type BridgeNavigation,
  ReactRemote as CoreReactRemote,
  type CreateReactRemote,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import React, { useContext, useEffect, useMemo, useRef } from 'react';
import { addBasename, normalizeBasename, removeBasename } from './location';
import {
  type ModernReactRemoteComponent,
  type ModernReactRemoteInputProps,
  useMountBasename,
  useResolvedModernRemoteProps,
} from './remote.routing';

export {
  useRemoteBasename,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './remote.routing';

function RoutedRemote({
  props,
  inferBasename = false,
  ...options
}: ReactRemoteProps & { inferBasename?: boolean }) {
  const basename = useMountBasename(options.basename, inferBasename);
  const context = useContext(UNSAFE_NavigationContext);
  const location = useLocation();
  const navigate = useNavigate();
  const fullLocation = addBasename(
    `${location.pathname}${location.search}${location.hash}`,
    context.basename,
  );
  const current = useRef({
    fullLocation,
    navigate,
    routerBase: context.basename,
    navigator: context.navigator,
  });
  current.current = {
    fullLocation,
    navigate,
    routerBase: context.basename,
    navigator: context.navigator,
  };
  const state = useMemo(() => {
    const listeners = new Set<() => void>();
    const adapter: BridgeNavigation = {
      createHref: to => current.current.navigator.createHref(to),
      getLocation: () => current.current.fullLocation,
      subscribe: listener => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      navigate: (to, next) => {
        if (typeof to === 'number') return current.current.navigate(to);
        const target = removeBasename(to, current.current.routerBase);
        if (target === undefined)
          throw new Error(
            'Remote navigation is outside the host Router basename.',
          );
        return current.current.navigate(target, next);
      },
    };
    return { adapter, listeners };
  }, []);
  useEffect(() => {
    for (const listener of state.listeners) listener();
  }, [state, fullLocation, location.key]);
  return (
    <CoreReactRemote
      key={basename}
      {...options}
      basename={basename}
      navigation={
        options.navigation ??
        (basename !== undefined && !options.memoryRoute
          ? state.adapter
          : undefined)
      }
      props={props}
    />
  );
}

function ServerRoutedRemote({
  inferBasename = false,
  ...options
}: ReactRemoteProps & { inferBasename?: boolean }) {
  const basename = useMountBasename(options.basename, inferBasename);
  return <CoreReactRemote key={basename} {...options} basename={basename} />;
}

/** Generic consumption stays independent unless a mount prefix is supplied. */
function ModernReactRemote(input: ModernReactRemoteInputProps) {
  const options = useResolvedModernRemoteProps(input);
  const context = useContext(UNSAFE_NavigationContext);
  if (typeof window === 'undefined') {
    return context ? (
      <ServerRoutedRemote {...options} />
    ) : (
      <CoreReactRemote {...options} />
    );
  }
  return context ? (
    <RoutedRemote {...options} />
  ) : (
    <BrowserRemote {...options} />
  );
}

// Keep the framework adapter on Core's callable contracts so remote source,
// export selection and business-props inference cannot diverge between entries.
export const ReactRemote = ModernReactRemote as ModernReactRemoteComponent;

export const createReactRemote = ((options: CreateReactRemoteOptions) =>
  (props: Record<string, unknown>) => (
    <ModernReactRemote {...options} props={props} />
  )) as CreateReactRemote;

/** Use in the Modern route that owns the application's URL. */
export const createModernReactRemote = ((options: CreateReactRemoteOptions) =>
  (props: Record<string, unknown>) =>
    typeof window === 'undefined' ? (
      <ServerRoutedRemote {...options} inferBasename props={props} />
    ) : (
      <RoutedRemote {...options} inferBasename props={props} />
    )) as CreateReactRemote;

/** Browser history compatibility for explicit mounts without a Modern Router. */
function BrowserRemote(options: ReactRemoteProps) {
  const basename =
    options.basename === undefined
      ? undefined
      : normalizeBasename(options.basename);
  const navigation = useMemo<BridgeNavigation>(
    () => ({
      getLocation: () =>
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      subscribe: listener => {
        window.addEventListener('popstate', listener);
        return () => window.removeEventListener('popstate', listener);
      },
      navigate: (to, next) => {
        if (typeof to === 'number') {
          window.history.go(to);
          return;
        }
        if (!to.startsWith('/') || to.startsWith('//'))
          throw new Error(
            'Remote navigation requires an absolute local pathname.',
          );
        if (next?.replace)
          window.history.replaceState(window.history.state, '', to);
        else window.history.pushState(null, '', to);
        window.dispatchEvent(
          new PopStateEvent('popstate', { state: window.history.state }),
        );
      },
    }),
    [],
  );
  return (
    <CoreReactRemote
      key={basename}
      {...options}
      basename={basename}
      navigation={
        options.navigation ??
        (basename !== undefined && !options.memoryRoute
          ? navigation
          : undefined)
      }
    />
  );
}
