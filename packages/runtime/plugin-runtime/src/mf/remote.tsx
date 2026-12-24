'use client';

import {
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate,
} from '@modern-js/runtime-utils/router';
import {
  type BridgeNavigation,
  createReactRemote as CoreCreateReactRemote,
  ReactRemote as CoreReactRemote,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import React, { useContext, useEffect, useMemo, useRef } from 'react';
import { addBasename, normalizeBasename, removeBasename } from './location';
import {
  DirectRemote,
  type ModernCreateReactRemote,
  type ModernCreateReactRemoteOptions,
  type ModernReactRemoteComponent,
  type ModernReactRemoteInputProps,
  ModernServerRemote,
  extractCoreCreateReactRemoteOptions,
  useInferredMountBasename,
  useResolvedModernRemoteProps,
} from './remote.routing';

export {
  useRemoteBasename,
  type ModernCreateReactRemote,
  type ModernCreateReactRemoteOptions,
  type ModernReactRemoteAutoInject,
  type ModernReactRemoteAutoInjectOptions,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './remote.routing';

function RoutedRemote({
  props,
  inferBasename = false,
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & {
  inferBasename?: boolean;
  injectInstance?: boolean;
}) {
  const options = useResolvedModernRemoteProps(
    { ...input, props } as ModernReactRemoteInputProps,
    injectInstance,
  );
  const basename = useInferredMountBasename(
    options.basename,
    inferBasename,
    Boolean(options.memoryRoute),
  );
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
    />
  );
}

/** Browser history compatibility for explicit mounts without a Modern Router. */
function BrowserRemote({
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & { injectInstance?: boolean }) {
  const options = useResolvedModernRemoteProps(input, injectInstance);
  const basename =
    options.basename === undefined
      ? undefined
      : normalizeBasename(options.basename);
  const navigation = useMemo<BridgeNavigation>(
    () => ({
      createHref: to => to,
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

function ModernBrowserRemote({
  inferBasename = false,
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & {
  inferBasename?: boolean;
  injectInstance?: boolean;
}) {
  const context = useContext(UNSAFE_NavigationContext);
  return context ? (
    <RoutedRemote
      {...input}
      inferBasename={inferBasename}
      injectInstance={injectInstance}
    />
  ) : (
    <BrowserRemote {...input} injectInstance={injectInstance} />
  );
}

/** Internal generic component kept for package-internal callers and tests. */
function ModernReactRemote(input: ModernReactRemoteInputProps) {
  if (typeof window === 'undefined') {
    return <ModernServerRemote {...input} />;
  }
  return <ModernBrowserRemote {...input} />;
}

export const ReactRemote = ModernReactRemote as ModernReactRemoteComponent;

/**
 * Create a remote React component / application wrapper for Modern.js hosts.
 *
 * By default (`autoInject: true`), automatically injects the active MF runtime
 * `instance`, infers the matched Modern.js route `basename` (unless `basename`
 * or `memoryRoute` is provided), connects host Router `BridgeNavigation`, and
 * wires SSR routing context.
 *
 * Pass `autoInject: false` to bypass Modern.js auto-injection completely and
 * delegate directly to `@module-federation/bridge-react`'s native
 * `createReactRemote`. Explicit `instance`, `basename`, `navigation`,
 * `memoryRoute`, `ssr`, and `noSSR` options always override auto-injected values.
 */
export const createReactRemote = ((options: ModernCreateReactRemoteOptions) => {
  const { coreOptions, inject } = extractCoreCreateReactRemoteOptions(options);
  if (!inject.instance && !inject.router && !inject.ssr) {
    return CoreCreateReactRemote(coreOptions);
  }
  return function ModernCreatedReactRemote(props: Record<string, unknown>) {
    if (typeof window === 'undefined') {
      if (!inject.ssr || !inject.router) {
        return (
          <DirectRemote
            {...(coreOptions as ReactRemoteProps)}
            props={props}
            injectInstance={inject.instance}
          />
        );
      }
      return (
        <ModernServerRemote
          {...(coreOptions as ReactRemoteProps)}
          props={props}
          injectInstance={inject.instance}
          inferBasename
        />
      );
    }
    if (!inject.router) {
      return (
        <DirectRemote
          {...(coreOptions as ReactRemoteProps)}
          props={props}
          injectInstance={inject.instance}
        />
      );
    }
    return (
      <ModernBrowserRemote
        {...(coreOptions as ReactRemoteProps)}
        props={props}
        injectInstance={inject.instance}
        inferBasename
      />
    );
  };
}) as ModernCreateReactRemote;
