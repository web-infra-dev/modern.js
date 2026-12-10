import {
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
} from '@modern-js/runtime-utils/router';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemoteOptions,
  type ReactRemoteComponent,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import { getInstance, loadRemote } from '@module-federation/enhanced/runtime';
import React, { useContext, useMemo } from 'react';
import { addBasename, normalizeBasename } from './location';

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

export type ModernReactRemoteInputProps =
  | ReactRemoteProps
  | ModernReactRemoteByIdProps;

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
): ReactRemoteProps {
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

  const { id: _id, ...rest } = input as ModernReactRemoteInputProps & {
    id?: string;
  };
  return {
    ...rest,
    ...(activeInstance ? { instance: activeInstance } : {}),
    remote: resolvedRemote,
  } as ReactRemoteProps;
}

/** Infer the local route boundary rather than the deepest match or splat. */
export function useMountBasename(explicit: string | undefined, infer: boolean) {
  const navigation = useContext(UNSAFE_NavigationContext);
  const { matches } = useContext(UNSAFE_RouteContext);
  if (explicit !== undefined) return normalizeBasename(explicit);
  if (!infer) return undefined;
  if (!navigation || !matches.length)
    throw new Error(
      'useRemoteBasename requires a Modern route context. Pass basename to createReactRemote outside a Modern route.',
    );
  const local = matches[matches.length - 1].pathnameBase;
  return normalizeBasename(addBasename(local, navigation.basename));
}

export function useRemoteBasename(explicit?: string) {
  return useMountBasename(explicit, true)!;
}

export function ServerRoutedRemote({
  inferBasename = false,
  ...options
}: ReactRemoteProps & { inferBasename?: boolean }) {
  const basename = useMountBasename(options.basename, inferBasename);
  return React.createElement(
    CoreReactRemote as React.ComponentType<ReactRemoteProps>,
    {
      key: basename,
      ...options,
      basename,
    },
  );
}
