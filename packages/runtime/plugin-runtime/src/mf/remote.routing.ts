import {
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
} from '@modern-js/runtime-utils/router';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemoteOptions as CoreCreateReactRemoteOptions,
  type InferRemoteProps,
  type ReactRemoteComponent,
  type ReactRemoteProps,
  type RemoteExportName,
  type RemoteSource,
} from '@module-federation/bridge-react/base';
import { getInstance, loadRemote } from '@module-federation/enhanced/runtime';
import React, { useContext, useMemo } from 'react';
import {
  addBasename,
  normalizeBasename,
  sliceRawPathnameBase,
} from './location';

export interface ModernReactRemoteAutoInjectOptions {
  /**
   * Automatically resolve and inject the active Module Federation runtime
   * instance when `options.instance` is omitted.
   * @default true
   */
  instance?: boolean;
  /**
   * Automatically infer the active Modern.js route `basename` (when neither
   * `basename` nor `memoryRoute` is provided) and wire the Modern.js Router
   * or browser history `BridgeNavigation` adapter.
   * @default true
   */
  router?: boolean;
  /**
   * Enable Modern.js SSR routing / context integration on the server.
   * @default true
   */
  ssr?: boolean;
}

export type ModernReactRemoteAutoInject =
  | boolean
  | ModernReactRemoteAutoInjectOptions;

export interface ResolvedAutoInject {
  instance: boolean;
  router: boolean;
  ssr: boolean;
}

export type ModernCreateReactRemoteOptions<
  Source extends RemoteSource = RemoteSource,
  Export extends string = string,
> = CoreCreateReactRemoteOptions<Source, Export> & {
  /**
   * Controls Modern.js automatic injection of the active MF runtime instance,
   * host Router `basename` / `BridgeNavigation`, and SSR routing context.
   *
   * - `true` (default): enable all Modern.js auto-injections.
   * - `false`: bypass Modern.js wrappers completely and delegate directly to
   *   `@module-federation/bridge-react`'s native `createReactRemote`.
   * - `{ instance?, router?, ssr? }`: toggle individual injection dimensions.
   *
   * Explicit `instance`, `basename`, `navigation`, `memoryRoute`, `ssr`, and
   * `noSSR` options always take precedence over auto-injected values.
   *
   * @default true
   */
  autoInject?: ModernReactRemoteAutoInject;
  /**
   * Explicit SSR toggle. When `false`, sets `noSSR: true`; when `true`, sets
   * `noSSR: false` unless `noSSR` is explicitly provided.
   */
  ssr?: boolean;
};

type DefaultRemoteExport<Source extends RemoteSource> =
  RemoteSource extends Source
    ? RemoteExportName<Source>
    : Extract<'default', RemoteExportName<Source>>;

type ConsumerProps<
  Props extends object,
  Source extends RemoteSource,
  Export extends string,
> = RemoteSource extends Source ? Props : InferRemoteProps<Source, Export>;

export interface ModernCreateReactRemote {
  <
    Props extends object = Record<string, unknown>,
    Source extends RemoteSource = RemoteSource,
    Export extends RemoteExportName<Source> = DefaultRemoteExport<Source>,
  >(
    options: ModernCreateReactRemoteOptions<Source, Export>,
  ): React.ComponentType<ConsumerProps<Props, Source, Export>>;
}

export type ModernReactRemoteByIdProps<
  Props extends object = Record<string, unknown>,
> = Omit<CoreCreateReactRemoteOptions, 'remote'> & {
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

export type ModernReactRemoteInputProps =
  | ReactRemoteProps
  | ModernReactRemoteByIdProps;

export function resolveAutoInject(
  autoInject: ModernReactRemoteAutoInject | undefined,
): ResolvedAutoInject {
  if (autoInject === false) {
    return { instance: false, router: false, ssr: false };
  }
  if (autoInject === undefined || autoInject === true) {
    return { instance: true, router: true, ssr: true };
  }
  return {
    instance: autoInject.instance !== false,
    router: autoInject.router !== false,
    ssr: autoInject.ssr !== false,
  };
}

export function extractCoreCreateReactRemoteOptions(
  options: ModernCreateReactRemoteOptions,
): {
  coreOptions: CoreCreateReactRemoteOptions;
  inject: ResolvedAutoInject;
} {
  const { autoInject, ssr, ...rest } = options;
  const inject = resolveAutoInject(autoInject);
  const coreOptions: CoreCreateReactRemoteOptions = {
    ...rest,
    ...(rest.noSSR === undefined && ssr !== undefined ? { noSSR: !ssr } : {}),
  };
  return { coreOptions, inject };
}

function resolveDefaultFederationInstance() {
  return (
    getInstance() ||
    (
      globalThis as {
        __FEDERATION__?: {
          __INSTANCES__?: Array<ReturnType<typeof getInstance>>;
        };
      }
    ).__FEDERATION__?.__INSTANCES__?.[0] ||
    null
  );
}

export function useResolvedModernRemoteProps(
  input: ModernReactRemoteInputProps,
  injectInstance = true,
): ReactRemoteProps {
  const id = 'id' in input ? input.id : undefined;
  const rawRemote = 'remote' in input ? input.remote : undefined;
  const hasExplicitInstance = input.instance !== undefined;
  const activeInstance = hasExplicitInstance
    ? input.instance
    : injectInstance
      ? resolveDefaultFederationInstance()
      : undefined;
  const resolvedRemote = useMemo(() => {
    if (rawRemote) return rawRemote;
    if (typeof id === 'string' && id) {
      return () => {
        const active = hasExplicitInstance
          ? input.instance
          : activeInstance ||
            (injectInstance ? resolveDefaultFederationInstance() : null);
        return active ? active.loadRemote(id) : loadRemote(id);
      };
    }
    throw new Error(
      'ReactRemote requires either a `remote` loader function or a remote `id`.',
    );
  }, [id, rawRemote, hasExplicitInstance, input.instance, activeInstance, injectInstance]);

  const { id: _id, ...rest } = input as ModernReactRemoteInputProps & {
    id?: string;
  };
  return {
    ...rest,
    ...(hasExplicitInstance
      ? { instance: input.instance }
      : activeInstance
        ? { instance: activeInstance }
        : {}),
    remote: resolvedRemote,
  } as ReactRemoteProps;
}

/** Infer the local route boundary rather than the deepest match or splat. */
export function useMountBasename(explicit: string | undefined, infer: boolean) {
  const navigation = useContext(UNSAFE_NavigationContext);
  const locationContext = useContext(UNSAFE_LocationContext);
  const { matches } = useContext(UNSAFE_RouteContext);
  if (explicit !== undefined) return normalizeBasename(explicit);
  if (!infer) return undefined;
  if (!navigation || !matches.length)
    throw new Error(
      'useRemoteBasename requires a Modern route context. Pass basename to createReactRemote outside a Modern route.',
    );
  const local = sliceRawPathnameBase(
    locationContext?.location?.pathname,
    matches[matches.length - 1].pathnameBase,
  );
  return normalizeBasename(addBasename(local, navigation.basename));
}

/**
 * Infer the local route boundary when inside a Modern route and no explicit
 * `basename` or `memoryRoute` was provided; gracefully returns `undefined`
 * outside a Modern route context.
 */
export function useInferredMountBasename(
  explicit: string | undefined,
  infer: boolean,
  hasMemoryRoute: boolean,
): string | undefined {
  const navigation = useContext(UNSAFE_NavigationContext);
  const locationContext = useContext(UNSAFE_LocationContext);
  const { matches } = useContext(UNSAFE_RouteContext);
  if (explicit !== undefined) return normalizeBasename(explicit);
  if (!infer || hasMemoryRoute) return undefined;
  if (!navigation || !matches.length) return undefined;
  const local = sliceRawPathnameBase(
    locationContext?.location?.pathname,
    matches[matches.length - 1].pathnameBase,
  );
  return normalizeBasename(addBasename(local, navigation.basename));
}

export function useRemoteBasename(explicit?: string) {
  return useMountBasename(explicit, true)!;
}

/** Pass through to CoreReactRemote without subscribing to Modern Router contexts. */
export function DirectRemote({
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & { injectInstance?: boolean }) {
  const options = useResolvedModernRemoteProps(input, injectInstance);
  return React.createElement(
    CoreReactRemote as React.ComponentType<ReactRemoteProps>,
    options,
  );
}

export function ServerRoutedRemote({
  inferBasename = false,
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & {
  inferBasename?: boolean;
  injectInstance?: boolean;
}) {
  const options = useResolvedModernRemoteProps(input, injectInstance);
  const basename = useInferredMountBasename(
    options.basename,
    inferBasename,
    Boolean(options.memoryRoute),
  );
  return React.createElement(
    CoreReactRemote as React.ComponentType<ReactRemoteProps>,
    {
      key: basename,
      ...options,
      basename,
    },
  );
}

export function ModernServerRemote({
  inferBasename = false,
  injectInstance = true,
  ...input
}: ModernReactRemoteInputProps & {
  inferBasename?: boolean;
  injectInstance?: boolean;
}) {
  const context = useContext(UNSAFE_NavigationContext);
  if (context) {
    return React.createElement(ServerRoutedRemote, {
      ...input,
      inferBasename,
      injectInstance,
    });
  }
  return React.createElement(DirectRemote, {
    ...input,
    injectInstance,
  });
}
