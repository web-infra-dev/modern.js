'use client';

import { UNSAFE_NavigationContext } from '@modern-js/runtime-utils/router';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemote,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import React, { useContext } from 'react';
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
  inferBasename = false,
  ...options
}: ReactRemoteProps & { inferBasename?: boolean }) {
  const basename = useMountBasename(options.basename, inferBasename);
  return <CoreReactRemote key={basename} {...options} basename={basename} />;
}

function ModernReactRemote(input: ModernReactRemoteInputProps) {
  const options = useResolvedModernRemoteProps(input);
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
