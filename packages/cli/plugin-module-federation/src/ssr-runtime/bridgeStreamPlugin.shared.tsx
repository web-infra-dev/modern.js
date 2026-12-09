import React from 'react';
import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';
import {
  BridgeSSRContext,
  type BridgeSSRContextValue,
} from '@module-federation/bridge-react/ssr';
import type { BridgeSSRControllerOptions } from '@module-federation/bridge-react/ssr-edge';

export interface BridgeSSRStreamController {
  context: BridgeSSRContextValue;
  getBootstrap(): string;
  processReadableStream(
    input: ReadableStream<Uint8Array>,
  ): ReadableStream<Uint8Array>;
  processStream?(input: unknown): unknown;
  abort(reason?: unknown): void;
}

/** Shared Modern.js stream SSR runtime adapter parameterized by platform controller factory. */
export function createBridgeStreamRuntimePlugin<
  TController extends BridgeSSRStreamController,
>(
  createController: (options: BridgeSSRControllerOptions) => TController,
  includeNodeStream = false,
): () => RuntimePlugin<Required<RuntimePluginExtends>> {
  return () => ({
    name: '@modern-js/module-federation-bridge-stream',
    setup(api) {
      api.extendStreamSSR(() => {
        let controller: TController;
        return {
          init(params) {
            const { request, nonce, shellEndMarker, identifierPrefix } = params;
            if (!request || !shellEndMarker || !identifierPrefix) {
              throw new Error(
                'Modern Bridge SSR requires a request, shell marker and identifier prefix.',
              );
            }
            controller = createController({
              request,
              work: params.work,
              nonce,
              shellEndMarker,
              identifierPrefix,
              onError(error, instanceId) {
                params.runtimeContext?.ssrContext?.onError?.(
                  error,
                  `Bridge SSR (${instanceId})`,
                );
              },
            });
          },
          modifyRootElement(element) {
            return (
              <BridgeSSRContext.Provider value={controller.context}>
                {element}
              </BridgeSSRContext.Provider>
            );
          },
          getBootstrapScripts() {
            return controller.getBootstrap();
          },
          ...(includeNodeStream
            ? {
                processStream(input) {
                  return controller.processStream!(
                    input,
                  ) as NodeJS.ReadWriteStream;
                },
              }
            : {}),
          processReadableStream(input) {
            return controller.processReadableStream(input);
          },
          abort(reason?: unknown) {
            controller?.abort(reason);
          },
        };
      });
    },
  });
}
