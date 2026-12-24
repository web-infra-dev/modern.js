'use client';

import {
  createReactRemote as CoreCreateReactRemote,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import React from 'react';
import {
  DirectRemote,
  type ModernCreateReactRemote,
  type ModernCreateReactRemoteOptions,
  type ModernReactRemoteComponent,
  type ModernReactRemoteInputProps,
  ModernServerRemote,
  extractCoreCreateReactRemoteOptions,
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

function ModernReactRemote(input: ModernReactRemoteInputProps) {
  return <ModernServerRemote {...input} />;
}

export const ReactRemote = ModernReactRemote as ModernReactRemoteComponent;

export const createReactRemote = ((options: ModernCreateReactRemoteOptions) => {
  const { coreOptions, inject } = extractCoreCreateReactRemoteOptions(options);
  if (!inject.instance && !inject.router && !inject.ssr) {
    return CoreCreateReactRemote(coreOptions);
  }
  return function ModernCreatedReactRemote(props: Record<string, unknown>) {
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
  };
}) as ModernCreateReactRemote;
