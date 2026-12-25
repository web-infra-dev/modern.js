import React from 'react';
import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';
import {
  BridgeSSRContext,
  createBridgeSSRController,
} from '@module-federation/bridge-react/ssr';
import {
  createEdgeBridgeServiceIngressMiddleware,
  resolveEdgeServicePolicies,
  resolveEdgeServiceRemotes,
} from '../server/edgeService';
import type { ServiceConsumerServerOptions } from '../server/serviceServerConfig';
import { SERVICE_INGRESS_PREFIX } from '../servicePath';
import type { ServiceRemote } from '../serviceRemotes';
import {
  buildNextConsumedSnapshotScript,
  ensureRequestConsumedState,
} from './ssrConsumedTracker';

function appendReadableConsumedSnapshots(
  stream: ReadableStream<Uint8Array>,
  request: object | undefined,
  shellEndMarker: string | undefined,
  nonce?: string,
): ReadableStream<Uint8Array> {
  if (!request) {
    return stream;
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let shellPassed = !shellEndMarker;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (!shellPassed) {
          const text = decoder.decode(chunk, { stream: true });
          controller.enqueue(chunk);
          if (shellEndMarker && text.includes(shellEndMarker)) {
            shellPassed = true;
            const tag = buildNextConsumedSnapshotScript({ request, nonce });
            if (tag) {
              controller.enqueue(encoder.encode(tag));
            }
          }
          return;
        }
        const tag = buildNextConsumedSnapshotScript({ request, nonce });
        if (tag) {
          controller.enqueue(encoder.encode(tag));
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (shellPassed) {
          const tag = buildNextConsumedSnapshotScript({ request, nonce });
          if (tag) {
            controller.enqueue(encoder.encode(tag));
          }
        }
      },
    }),
  );
}

/** Edge / webworker builds compose Web ReadableStreams without node:stream. */
export const bridgeStreamPlugin = (
  options?: {
    name?: string;
    remotes: ServiceRemote[];
    allowDynamicRemotes?: boolean;
  },
  consumer?: ServiceConsumerServerOptions,
): RuntimePlugin<Required<RuntimePluginExtends>> => ({
  name: '@modern-js/module-federation-bridge-stream',
  setup(api) {
    if (
      options &&
      (options.remotes.length ||
        options.allowDynamicRemotes ||
        consumer?.remotes?.length ||
        options.name)
    ) {
      const ingress = createEdgeBridgeServiceIngressMiddleware(
        () => resolveEdgeServicePolicies(options.name, consumer),
        {
          ...consumer,
          name: options.name,
          remotes: () =>
            resolveEdgeServiceRemotes(
              options.name,
              options.remotes,
              consumer?.remotes,
            ),
          allowDynamicRemotes: options.allowDynamicRemotes,
        },
      );
      api.onDispose(() => ingress.dispose());
      api.onBeforeRender(async (context, interrupt) => {
        const request = (
          context as { ssrContext?: { request: { raw?: Request } } }
        ).ssrContext?.request.raw;
        if (
          request &&
          new URL(request.url).pathname.startsWith(SERVICE_INGRESS_PREFIX)
        ) {
          const result = await ingress(
            { req: { raw: request }, get: () => undefined },
            async () => {},
          );
          if (result instanceof Response) return interrupt(result);
        }
      });
    }
    api.onBeforeRender((context: Record<string, any>) => {
      const ssrContext = context.ssrContext;
      const rawRequest = ssrContext?.request?.raw;
      ensureRequestConsumedState(rawRequest);
      if (rawRequest && Array.isArray(ssrContext?.htmlModifiers)) {
        const nonce = ssrContext.nonce;
        ssrContext.htmlModifiers.push((html: string) => {
          const tag = buildNextConsumedSnapshotScript({
            request: rawRequest,
            nonce,
            existingHtml: html,
          });
          if (!tag) return html;
          return html.includes('</head>')
            ? html.replace('</head>', `${tag}</head>`)
            : `${tag}${html}`;
        });
      }
    });
    api.extendStreamSSR(() => {
      let controller: ReturnType<typeof createBridgeSSRController>;
      let activeRequest: object | undefined;
      let activeNonce: string | undefined;
      let activeShellEndMarker: string | undefined;
      return {
        init(params) {
          const { request, nonce, shellEndMarker, identifierPrefix } = params;
          if (!request || !shellEndMarker || !identifierPrefix) {
            throw new Error(
              'Modern Bridge SSR requires a request, shell marker and identifier prefix.',
            );
          }
          activeRequest = request;
          activeNonce = nonce;
          activeShellEndMarker = shellEndMarker;
          ensureRequestConsumedState(request);
          controller = createBridgeSSRController({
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
          const bridgeBootstrap = controller.getBootstrap();
          const consumedScript = buildNextConsumedSnapshotScript({
            request: activeRequest,
            nonce: activeNonce,
          });
          return `${consumedScript}${bridgeBootstrap}`;
        },
        processReadableStream(input) {
          return appendReadableConsumedSnapshots(
            input.pipeThrough(controller.createTransformStream()),
            activeRequest,
            activeShellEndMarker,
            activeNonce,
          );
        },
        abort(reason?: unknown) {
          controller?.abort(reason);
        },
      };
    });
  },
});
