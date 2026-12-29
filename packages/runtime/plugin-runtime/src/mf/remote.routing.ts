import {
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
} from '@modern-js/runtime-utils/router';
import {
  type BridgeHostRouterHookContext,
  type BridgeHostRouterState,
  type CreateReactRemoteOptions as CoreCreateReactRemoteOptions,
  type FactoryCreateReactRemote,
  type FactoryCreateReactRemoteOptions,
  type FactoryReactRemoteByIdProps,
  type FactoryReactRemoteComponent,
  type ReactRemoteAutoInject,
  type ReactRemoteAutoInjectOptions,
  type ReactRemoteProps,
  type ResolvedReactRemoteAutoInject,
} from '@module-federation/react';
import { getInstance } from '@module-federation/enhanced/runtime';
import { useContext } from 'react';
import {
  addBasename,
  normalizeBasename,
  sliceRawPathnameBase,
} from './location';

export type ModernReactRemoteAutoInjectOptions = ReactRemoteAutoInjectOptions;
export type ModernReactRemoteAutoInject = ReactRemoteAutoInject;
export type ResolvedAutoInject = ResolvedReactRemoteAutoInject;
export type ModernCreateReactRemoteOptions<
  Source extends () => unknown = () => unknown,
  Export extends string = string,
> = FactoryCreateReactRemoteOptions<Source, Export>;
export type ModernCreateReactRemote = FactoryCreateReactRemote;
export type ModernReactRemoteByIdProps<
  Props extends object = Record<string, unknown>,
> = FactoryReactRemoteByIdProps<Props>;
export type ModernReactRemoteComponent = FactoryReactRemoteComponent;
export type ModernReactRemoteInputProps =
  | ReactRemoteProps
  | ModernReactRemoteByIdProps;

export function resolveDefaultFederationInstance() {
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

/** Thin Modern.js server host router adapter passed to `@module-federation/react`'s `createReactRemoteFactory`. */
export function useModernServerHostRouter({
  explicitBasename,
  inferBasename,
  hasMemoryRoute,
}: BridgeHostRouterHookContext): BridgeHostRouterState | null {
  const navigation = useContext(UNSAFE_NavigationContext);
  const basename = useInferredMountBasename(
    explicitBasename,
    inferBasename,
    hasMemoryRoute,
  );
  if (!navigation) return null;
  return { basename };
}

export type { CoreCreateReactRemoteOptions };
