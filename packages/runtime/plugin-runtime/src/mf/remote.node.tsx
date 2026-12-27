'use client';

import { createReactRemoteFactory } from '@module-federation/react';
import {
  resolveDefaultFederationInstance,
  useModernServerHostRouter,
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

export const { createReactRemote, ReactRemote } = createReactRemoteFactory({
  getInstance: resolveDefaultFederationInstance,
  useHostRouter: useModernServerHostRouter,
  defaultInferBasename: true,
});
