import { cancellationPlugin } from '../core/application/cancellation';
import { disposeAfterError } from '../core/application/cleanup';
import type { RequestHandlerOptions } from '@modern-js/app-tools';
import React from 'react';
import { createScopedRoot } from '../core/react/scope.node';
import {
  createScopeRuntime,
  PreparedScopeContext,
  type ScopedRootDefinition,
} from '../core/react/scopeDefinition';
import { wrapRuntimeContextProvider } from '../core/react/wrapper';
import { createRequestHandler } from '../core/server/requestHandler';
import { normalizeMemoryRouterConfig } from '../router/runtime/memory';
import type { MemoryRouterConfig } from '../router/runtime/types';
import { serializeErrors } from '../router/runtime/utils';
import { ApplicationShell } from './ApplicationShell';
import { APPLICATION_SNAPSHOT_PROTOCOL } from './constants';
import type { ApplicationDataPatch, ApplicationSnapshot } from './types';

export type { ApplicationDataPatch, ApplicationSnapshot } from './types';

const loadRenderApplicationTree = () =>
  process.env.MODERN_SSR_ENV === 'edge'
    ? import('./renderTree.worker').then(m => m.renderApplicationTree)
    : import('./renderTree.node').then(m => m.renderApplicationTree);

export interface RenderApplicationOptions {
  /** Complete producer work owned by the invoking SSR request. */
  work?: RequestHandlerOptions['work'];
  identifierPrefix: string;
  definition: ScopedRootDefinition;
  memoryRoute?: Exclude<MemoryRouterConfig, boolean>;
  /** Already wrapped by Modern createRoot; do not wrap the component again. */
  element?: React.ReactElement;
  basename?: string;
  props?: Record<string, unknown>;
  mountId?: string;
  consumer?: {
    moduleName: string;
    expose: string;
    versionOrUrl: string;
  };
  plugins?: import('../core/plugin').RuntimePlugin<any>[];
  nonce?: string;
  signal?: AbortSignal;
  loaderContext?: Map<string, unknown>;
  onError?: (error: unknown) => void;
}

export interface ApplicationStream {
  stream: ReadableStream<Uint8Array>;
  hydration: {
    snapshot: Promise<ApplicationSnapshot>;
    updates: ReadableStream<ApplicationDataPatch>;
    /** ID of the template that terminates the complete React shell. */
    shellMarker: string;
  };
  cancel: (reason?: unknown) => void;
}

/**
 * Render the application's existing scope using its own runtime and React renderer.
 * The caller owns framing, transport, assets, and the outer HTML document.
 */
export async function renderApplication(
  request: Request,
  options: RenderApplicationOptions,
): Promise<ApplicationStream> {
  if (!options.identifierPrefix) {
    throw new Error('renderApplication requires a unique identifierPrefix');
  }
  const signal = options.signal || request.signal;
  signal.throwIfAborted();
  const normalizedMemory = normalizeMemoryRouterConfig(
    options.memoryRoute,
    '/',
    options.basename,
  );
  if (normalizedMemory) {
    request = new Request(
      new URL(normalizedMemory.activePath || '/', request.url),
      request,
    );
  }
  if (options.signal) request = new Request(request, { signal });
  const basename = normalizedMemory
    ? normalizedMemory.basename || '/'
    : options.basename || '/';
  const props = options.props || {};
  let result: ApplicationStream | undefined;
  const prepared = createScopeRuntime(options.definition, {
    isBrowser: false,
    basename,
    initialUrl: request.url,
    memory: Boolean(options.memoryRoute),
    context: options.memoryRoute
      ? { _internalMemoryRoute: options.memoryRoute }
      : undefined,
    mountId: options.mountId,
    consumer: options.consumer,
    observeRouteCommits: true,
    plugins: [
      cancellationPlugin(signal, options.onError, options.work),
      ...(options.plugins || []),
    ],
  });
  const Root = createScopedRoot(options.definition);
  const renderTree = await loadRenderApplicationTree();

  const handler = await createRequestHandler(
    async (_request, Root, context) => {
      signal.throwIfAborted();
      const { runtimeContext } = context;
      const shellMarker = `${options.identifierPrefix}shell`;
      const app = (
        <PreparedScopeContext.Provider value={prepared}>
          {options.element || <Root {...props} />}
        </PreparedScopeContext.Provider>
      );
      const element = wrapRuntimeContextProvider(
        <ApplicationShell marker={shellMarker}>{app}</ApplicationShell>,
        runtimeContext,
      );
      const getSnapshot = (): Omit<ApplicationSnapshot, 'pending'> => {
        const router = runtimeContext.routerContext;
        return {
          protocol: APPLICATION_SNAPSHOT_PROTOCOL,
          reactVersion: React.version,
          identifierPrefix: options.identifierPrefix,
          shellMarker,
          url: request.url,
          basename,
          ...(options.memoryRoute ? { memoryRoute: options.memoryRoute } : {}),
          props,
          ...(options.mountId ? { mountId: options.mountId } : {}),
          ...(options.consumer ? { consumer: options.consumer } : {}),
          initialData: runtimeContext.initialData,
          i18nData: runtimeContext.__i18nData__,
          routerData: router
            ? {
                loaderData: router.loaderData,
                errors: serializeErrors(router.errors),
              }
            : undefined,
        };
      };
      result = await renderTree({
        element,
        identifierPrefix: options.identifierPrefix,
        nonce: options.nonce,
        shellMarker,
        signal,
        work: options.work,
        onError: options.onError,
        getSnapshot,
        dispose: () => prepared.dispose(),
      });
      return new Response(result.stream);
    },
    { instance: prepared, root: Root },
  );
  const entryName = options.definition.entryName || 'index';
  const noop = () => {};
  const handlerOptions = {
    work: options.work,
    resource: {
      entryName,
      route: { entryName, urlPath: basename, isSSR: true },
      routeManifest: {},
      loadableStats: {},
      htmlTemplate: '',
    },
    config: { ssr: { mode: 'stream' }, nonce: options.nonce },
    params: {},
    loaderContext: options.loaderContext || new Map(),
    monitors: {
      error: options.onError || noop,
      warn: noop,
      info: noop,
      debug: noop,
      trace: noop,
      push: noop,
      timing: noop,
      counter: noop,
    },
    onError: options.onError || noop,
    onTiming: noop,
  } as unknown as RequestHandlerOptions;
  let response: Response;
  try {
    response = await handler(request, handlerOptions);
  } catch (error) {
    disposeAfterError(error, prepared.dispose);
  }
  if (!result) {
    // Redirects and other short-circuit responses are not an application stream.
    disposeAfterError(response, prepared.dispose);
  }
  return result;
}
