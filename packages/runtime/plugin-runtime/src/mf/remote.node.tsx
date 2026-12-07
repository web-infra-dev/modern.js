'use client';

import React, { useContext, useMemo } from 'react';
import { getInstance, loadRemote } from '@module-federation/enhanced/runtime';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
  type CreateReactRemote,
  type ReactRemoteComponent,
} from '@module-federation/bridge-react/base';
import { UNSAFE_NavigationContext } from '@modern-js/runtime-utils/router';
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
  return context ? (
    <RoutedRemote {...options} />
  ) : (
    <CoreReactRemote {...options} />
  );
}

export const ReactRemote = ModernReactRemote as ModernReactRemoteComponent;
export const createReactRemote = ((options: CreateReactRemoteOptions) =>
  (props: Record<string, unknown>) => (
    <ModernReactRemote {...options} props={props} />
  )) as CreateReactRemote;
export const createModernReactRemote = ((options: CreateReactRemoteOptions) =>
  (props: Record<string, unknown>) => (
    <RoutedRemote {...options} props={props} inferBasename />
  )) as CreateReactRemote;
