import React from 'react';
import { Transform, type Readable } from 'node:stream';
import type { RuntimePlugin, RuntimePluginExtends } from '@modern-js/plugin';
import { BridgeSSRContext } from '@module-federation/bridge-react/ssr';
import { createBridgeSSRController } from '@module-federation/bridge-react/ssr-node';
import {
  buildNextConsumedSnapshotScript,
  ensureRequestConsumedState,
} from './ssrConsumedTracker';

function appendStreamConsumedSnapshots(
  stream: NodeJS.ReadWriteStream,
  request: object | undefined,
  shellEndMarker: string | undefined,
  nonce?: string,
): NodeJS.ReadWriteStream {
  if (!request) {
    return stream;
  }
  const encoder = new TextEncoder();
  let shellPassed = !shellEndMarker;
  const injector = new Transform({
    transform(chunk, _encoding, callback) {
      if (!shellPassed) {
        const text =
          typeof chunk === 'string'
            ? chunk
            : Buffer.isBuffer(chunk)
              ? chunk.toString('utf8')
              : Buffer.from(chunk).toString('utf8');
        this.push(chunk);
        if (shellEndMarker && text.includes(shellEndMarker)) {
          shellPassed = true;
          const tag = buildNextConsumedSnapshotScript({ request, nonce });
          if (tag) {
            this.push(Buffer.from(encoder.encode(tag)));
          }
        }
        callback();
        return;
      }
      const tag = buildNextConsumedSnapshotScript({ request, nonce });
      if (tag) {
        this.push(Buffer.from(encoder.encode(tag)));
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (shellPassed) {
        const tag = buildNextConsumedSnapshotScript({ request, nonce });
        if (tag) {
          this.push(Buffer.from(encoder.encode(tag)));
        }
      }
      callback();
    },
  });
  return stream.pipe(injector);
}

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

/** Modern supplies the request and document lifecycle. Core owns stream composition. */
export const bridgeStreamPlugin = (): RuntimePlugin<
  Required<RuntimePluginExtends>
> => ({
  name: '@modern-js/module-federation-bridge-stream',
  setup(api) {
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
        processStream(input) {
          const processed = controller.processStream(
            input as unknown as Readable,
          ) as unknown as NodeJS.ReadWriteStream;
          return appendStreamConsumedSnapshots(
            processed,
            activeRequest,
            activeShellEndMarker,
            activeNonce,
          );
        },
        processReadableStream(input) {
          return appendReadableConsumedSnapshots(
            controller.processReadableStream(input),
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
