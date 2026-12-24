import { isUtf8 } from 'buffer';
import { PassThrough, Readable, Transform } from 'stream';
import { StringDecoder } from 'string_decoder';
import { storage } from '@modern-js/runtime-utils/node';
import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';
import type { ReactElement } from 'react';
import { ESCAPED_SHELL_STREAM_END_MARK } from '../../../common';
import { RenderLevel } from '../../constants';
import { getGlobalInternalRuntimeContext } from '../../context';
import { getMonitors } from '../../context/monitors';
import { enqueueFromEntries, hasDeferredResolvers } from './deferredScript';
import { DeferredScriptOutputCoordinator } from './deferredScriptOutputCoordinator';
import {
  type CreateReadableStreamFromElement,
  ShellChunkStatus,
  createShellEndMarkSplitter,
  getReadableStreamFromString,
  resolveStreamingMode,
} from './shared';
import { getTemplates } from './template';

const defaultExtender = {
  modifyRootElement: (rootElement: ReactElement) => rootElement,
  getStyleTags: () => '',
  processStream: (stream: NodeJS.ReadWriteStream) => stream,
};

/**
 * A `StringDecoder` holds no bytes of an incomplete character after it has
 * decoded a non-empty, valid UTF-8 chunk: the chunk's first byte can't
 * continue an earlier character, and its last character is complete. A false
 * result doesn't mean that the decoder holds any bytes.
 */
const leavesDecoderEmpty = (chunk: Buffer): boolean =>
  chunk.length > 0 && isUtf8(chunk);

const shellEnd = Buffer.from(ESCAPED_SHELL_STREAM_END_MARK);

// If the next chunk could complete the marker, let the text splitter handle
// the boundary. Only the final marker.length - 1 bytes can start a partial match.
function endsWithMarkerPrefix(bytes: Buffer): boolean {
  const start = Math.max(0, bytes.length - shellEnd.length + 1);
  for (
    let i = bytes.indexOf(shellEnd[0], start);
    i !== -1;
    i = bytes.indexOf(shellEnd[0], i + 1)
  ) {
    if (bytes.compare(shellEnd, 0, bytes.length - i, i) === 0) {
      return true;
    }
  }
  return false;
}

function createShellReader(
  decoder: StringDecoder,
  shellBefore: string,
  shellAfter: string,
  allowBytes: boolean,
) {
  const split = createShellEndMarkSplitter();
  let parts: Buffer[] | undefined = allowBytes ? [] : undefined;

  return (bytes: Buffer) => {
    if (parts) {
      // React already encoded the shell. Keep complete UTF-8 chunks until
      // the first marker, without decoding and re-encoding the whole page.
      if (isUtf8(bytes)) {
        const index = bytes.indexOf(shellEnd);
        if (index === -1 && !endsWithMarkerPrefix(bytes)) {
          parts.push(bytes);
          return;
        }
        if (index !== -1 && index + shellEnd.length === bytes.length) {
          parts.unshift(Buffer.from(shellBefore));
          parts.push(bytes.subarray(0, index), Buffer.from(shellAfter));
          const html = Buffer.concat(parts);
          parts = undefined;
          return { html, afterMark: '' };
        }
      }

      // A split character, split marker or post-shell bytes require the
      // original decoder. The buffered prefix cannot contain a marker.
      for (const part of parts) {
        split(decoder.write(part));
      }
      parts = undefined;
    }

    const shell = split(decoder.write(bytes));
    if (shell) {
      return {
        html: shellBefore + shell.beforeMark + shellAfter,
        afterMark: shell.afterMark,
      };
    }
  };
}

export const createReadableStreamFromElement: CreateReadableStreamFromElement =
  async (request, rootElement, options) => {
    const { renderToPipeableStream } = await import('react-dom/server');
    const { runtimeContext, htmlTemplate, config, ssrConfig, entryName } =
      options;
    let shellChunkStatus = ShellChunkStatus.START;

    let renderLevel = RenderLevel.SERVER_RENDER;

    const forceStream2String = Boolean(process.env.MODERN_JS_STREAM_TO_STRING);
    // When a crawler visit the page, we should waiting for entrie content of page

    const { onReady } = resolveStreamingMode(request, forceStream2String);

    const internalRuntimeContext = getGlobalInternalRuntimeContext();
    const hooks = internalRuntimeContext.hooks;

    const extenders = hooks.extendStreamSSR.call() || [];

    if (extenders.length === 0) {
      extenders.push(defaultExtender);
    }

    extenders.forEach(extender => {
      if (extender.init) {
        extender.init({
          rootElement,
          forceStream2String,
        });
      }
    });

    let processedRootElement = rootElement;
    extenders.forEach(extender => {
      if (extender.modifyRootElement) {
        processedRootElement = extender.modifyRootElement(processedRootElement);
      }
    });

    return new Promise(resolve => {
      const { pipe: reactStreamingPipe } = renderToPipeableStream(
        processedRootElement,
        {
          nonce: config.nonce,
          identifierPrefix: SSR_HYDRATION_ID_PREFIX,
          [onReady]() {
            let styledComponentsStyleTags = '';
            extenders.forEach(extender => {
              if (extender.getStyleTags) {
                styledComponentsStyleTags += extender.getStyleTags();
              }
            });

            options[onReady]?.();

            getTemplates(htmlTemplate, {
              request,
              ssrConfig,
              renderLevel,
              runtimeContext,
              config,
              entryName,
              styledComponentsStyleTags,
            }).then(({ shellAfter, shellBefore }) => {
              const decoder = new StringDecoder('utf8');
              const pendingScripts: string[] = [];
              const outputState: {
                coordinator?: DeferredScriptOutputCoordinator;
              } = {};
              let deferredResolversComplete = Promise.resolve();
              let noDeferredResolvers = false;
              /**
               * Whether a React chunk may skip the decode -> string -> encode
               * round trip: the shell has been written, no resolver script can
               * be inserted, and the decoder holds no bytes of an earlier chunk.
               */
              let forwardChunks = false;

              const writeReact = (content: string) => {
                if (!outputState.coordinator) {
                  throw new Error('Deferred script coordinator is not ready');
                }
                outputState.coordinator.writeReact(content);
              };

              const body = new Transform({
                transform(chunk, _encoding, callback) {
                  try {
                    const bytes: Buffer = Buffer.isBuffer(chunk)
                      ? chunk
                      : Buffer.from(chunk);
                    if (shellChunkStatus !== ShellChunkStatus.FINISH) {
                      const shell = readShell(bytes);
                      if (shell) {
                        const { html, afterMark } = shell;
                        shellChunkStatus = ShellChunkStatus.FINISH;
                        if (typeof html === 'string') {
                          writeReact(html);
                        } else {
                          body.push(html);
                        }
                        if (afterMark) {
                          writeReact(afterMark);
                        }
                        // FINISH retains its shell lifecycle meaning. The coordinator
                        // becomes eligible only after this marker chunk's afterMark
                        // bytes have been observed, preserving their original order.
                        if (outputState.coordinator) {
                          outputState.coordinator.markShellFinished();
                          for (const script of pendingScripts) {
                            outputState.coordinator.enqueueResolver(script);
                          }
                          pendingScripts.length = 0;
                        }
                        forwardChunks =
                          noDeferredResolvers && leavesDecoderEmpty(bytes);
                      }
                    } else if (forwardChunks && isUtf8(bytes)) {
                      // The coordinator would emit the decoded string as is,
                      // and a complete, valid UTF-8 chunk encodes back to the
                      // same bytes, so push the chunk itself. Output chunks
                      // still end on character boundaries, which consumers
                      // that decode chunk by chunk rely on.
                      if (bytes.length > 0) {
                        // Copy a small view (e.g. a partial flush of React's
                        // 4 KB buffer) so that a stalled consumer doesn't keep
                        // the whole backing buffer alive while it's queued.
                        body.push(
                          bytes.length * 2 < bytes.buffer.byteLength
                            ? Buffer.from(bytes)
                            : bytes,
                        );
                      }
                    } else {
                      writeReact(decoder.write(bytes));
                      forwardChunks =
                        noDeferredResolvers && leavesDecoderEmpty(bytes);
                    }
                    callback();
                  } catch (e) {
                    if (e instanceof Error) {
                      callback(e);
                    } else {
                      callback(
                        new Error('Received unknown error when streaming'),
                      );
                    }
                  }
                },
                flush(callback) {
                  try {
                    writeReact(decoder.end());
                  } catch (error) {
                    callback(
                      error instanceof Error
                        ? error
                        : new Error('Received unknown error when streaming'),
                    );
                    return;
                  }

                  deferredResolversComplete.then(
                    () => {
                      try {
                        outputState.coordinator?.finish();
                        callback();
                      } catch (error) {
                        callback(
                          error instanceof Error
                            ? error
                            : new Error(
                                'Received unknown error when streaming',
                              ),
                        );
                      }
                    },
                    error => {
                      callback(
                        error instanceof Error
                          ? error
                          : new Error('Received unknown error when streaming'),
                      );
                    },
                  );
                },
              });

              const coordinator = new DeferredScriptOutputCoordinator(
                content => {
                  body.push(content);
                },
              );
              outputState.coordinator = coordinator;
              body.once('close', () => {
                coordinator.abort();
              });

              const passThrough = new PassThrough();

              // Transform the Node.js readable stream to a Web ReadableStream
              // For modern.js depend on hono.js, and we use Web standard
              const stream = Readable.toWeb(body) as ReadableStream<Uint8Array>;
              resolve(stream);

              let processedStream: NodeJS.ReadWriteStream = passThrough;
              extenders.forEach(extender => {
                if (extender.processStream) {
                  processedStream = extender.processStream(processedStream);
                }
              });

              // Inject router data scripts, enqueue until shell finished
              try {
                const storageContext = storage.useContext?.();
                const activeDeferreds = storageContext?.activeDeferreds;
                const deferredScriptKeys = storageContext?.deferredScriptKeys;

                /**
                 * activeDeferreds is injected into storageContext by @modern-js/runtime.
                 * @see packages/toolkit/runtime-utils/src/browser/nestedRoutes.tsx
                 */
                const entries: Array<[string, unknown]> =
                  activeDeferreds instanceof Map
                    ? Array.from(activeDeferreds.entries())
                    : [];

                if (hasDeferredResolvers(entries, deferredScriptKeys)) {
                  const enqueueScript = (s: string) => {
                    if (!outputState.coordinator) {
                      throw new Error(
                        'Deferred script coordinator is not ready',
                      );
                    }
                    if (shellChunkStatus === ShellChunkStatus.FINISH) {
                      outputState.coordinator.enqueueResolver(s);
                    } else {
                      pendingScripts.push(s);
                    }
                  };

                  deferredResolversComplete = enqueueFromEntries(
                    entries,
                    deferredScriptKeys,
                    config.nonce,
                    enqueueScript,
                  );
                } else {
                  coordinator.markNoResolvers();
                  noDeferredResolvers = true;
                }
              } catch (err) {
                const monitors = getMonitors();
                monitors.error('cannot inject router data script', err);
              }

              // Only the unmodified React stream has known buffer ownership.
              // Deferred scripts require the coordinator to inspect the shell.
              const readShell = createShellReader(
                decoder,
                shellBefore,
                shellAfter,
                noDeferredResolvers &&
                  extenders.every(e => e === defaultExtender),
              );
              reactStreamingPipe(passThrough);

              processedStream.pipe(body);
            });
          },

          onShellError(error: unknown) {
            renderLevel = RenderLevel.CLIENT_RENDER;
            getTemplates(htmlTemplate, {
              request,
              ssrConfig,
              renderLevel,
              runtimeContext,
              entryName,
              config,
            }).then(({ shellAfter, shellBefore }) => {
              const fallbackHtml = `${shellBefore}${shellAfter}`;

              const readableStream = getReadableStreamFromString(fallbackHtml);
              resolve(readableStream);
              options?.onShellError?.(error);
            });
          },
          onError(error: unknown) {
            renderLevel = RenderLevel.CLIENT_RENDER;

            options?.onError?.(error);
          },
        },
      );
    });
  };
