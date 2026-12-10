'use client';

import { UNSAFE_NavigationContext } from '@modern-js/runtime-utils/router';
import {
  ReactRemote as CoreReactRemote,
  type CreateReactRemote,
  type CreateReactRemoteOptions,
} from '@module-federation/bridge-react/base';
import React, { useContext } from 'react';
import {
  type ModernReactRemoteComponent,
  type ModernReactRemoteInputProps,
  ServerRoutedRemote,
  useResolvedModernRemoteProps,
} from './remote.routing';

export {
  useRemoteBasename,
  type ModernReactRemoteByIdProps,
  type ModernReactRemoteComponent,
} from './remote.routing';

function ModernReactRemote(input: ModernReactRemoteInputProps) {
  const options = useResolvedModernRemoteProps(input);
  const context = useContext(UNSAFE_NavigationContext);
  return context ? (
    <ServerRoutedRemote {...options} />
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
    <ServerRoutedRemote {...options} props={props} inferBasename />
  )) as CreateReactRemote;
