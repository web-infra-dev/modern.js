'use client';

import React, { useContext, useEffect, useMemo, useRef } from 'react';
import { getInstance, loadRemote } from '@module-federation/enhanced/runtime';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
  type BridgeNavigation,
  type CreateReactRemote,
  type ReactRemoteComponent,
} from '@module-federation/bridge-react/base';
import {
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
} from '@modern-js/runtime-utils/router';
import { addBasename, normalizeBasename, removeBasename } from './location';

import { useMountBasename } from './remote.routing';
export { useRemoteBasename } from './remote.routing';

export type ModernReactRemoteByIdProps<
  Props extends object = Record<string, unknown>,
> = Omit<CreateReactRemoteOptions, 'remote'> & {
  /** Serializable MF module ID (e.g. `'producer/ProductList'`) for RSC Server Component hosts. */
  id: string;
  remote?: never;
  props?: Props;
};

export interface ModernReactRemoteComponent extends ReactRemoteComponent {
  <Props extends object = Record<string, unknown>>(
    options: ModernReactRemoteByIdProps<Props>,
  ): React.ReactElement | null;
}

type ModernReactRemoteInputProps =
  ReactRemoteProps | ModernReactRemoteByIdProps;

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

function resolveDefaultFederationInstance() {
  const local = getInstance();
  if (local) return local;
  const instances = (
    globalThis as {
      __FEDERATION__?: {
        __INSTANCES__?: Array<ReturnType<typeof getInstance>>;
      };
    }
  ).__FEDERATION__?.__INSTANCES__;
  return instances?.[0] ?? null;
}

/** Generic consumption stays independent unless a mount prefix is supplied. */
function ModernReactRemote(input: ModernReactRemoteInputProps) {
  const id = 'id' in input ? input.id : undefined;
  const rawRemote = 'remote' in input ? input.remote : undefined;
  const activeInstance = input.instance || resolveDefaultFederationInstance();
  const resolvedRemote = useMemo(() => {
    if (rawRemote) return rawRemote;
    if (typeof id === 'string' && id) {
      return () => {
        const active = activeInstance || resolveDefaultFederationInstance();
        return active ? active.loadRemote(id) : loadRemote(id);
      };
    }
    throw new Error(
      'ReactRemote requires either a `remote` loader function or a remote `id`.',
    );
  }, [id, rawRemote, activeInstance]);
  const options = useMemo(() => {
    const { id: _id, ...rest } = input as ModernReactRemoteInputProps & {
      id?: string;
    };
    return {
      ...rest,
      ...(activeInstance ? { instance: activeInstance } : {}),
      remote: resolvedRemote,
    } as ReactRemoteProps;
  }, [input, resolvedRemote, activeInstance]);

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
