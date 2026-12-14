/**
 * forked and modified from https://github.com/devongovett/rsc-html-stream/blob/main/server.js
 * license at https://github.com/devongovett/rsc-html-stream/blob/main/LICENSE
 */
const encoder = new TextEncoder();
const closingTagsPattern = /<\/body>\s*<\/html>\s*$/i;

export function injectRSCPayload(
  rscStream: ReadableStream,
  {
    injectClosingTags = true,
  }: {
    injectClosingTags?: boolean;
  },
): TransformStream {
  const decoder = new TextDecoder();
  let resolveFlightDataPromise: (value: void) => void;
  const flightDataPromise = new Promise<void>(
    resolve => (resolveFlightDataPromise = resolve),
  );
  let startedRSC = false;
  let closed = false;
  let activeRSCReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  // Buffer all HTML chunks enqueued during the current tick of the event loop (roughly)
  // and write them to the output stream all at once. This ensures that we don't generate
  // invalid HTML by injecting RSC in between two partial chunks of HTML.
  const buffered: Uint8Array[] = [];
  let timeout: ReturnType<typeof setTimeout> | null = null;

  function safeEnqueue(
    controller: TransformStreamDefaultController<Uint8Array>,
    chunk: Uint8Array,
  ): boolean {
    if (closed) {
      return false;
    }
    try {
      controller.enqueue(chunk);
      return true;
    } catch {
      closed = true;
      return false;
    }
  }

  function flushBufferedChunks(
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    timeout = null;
    if (closed) {
      buffered.length = 0;
      return;
    }
    for (const chunk of buffered) {
      let buf = decoder.decode(chunk);
      if (closingTagsPattern.test(buf)) {
        buf = buf.replace(closingTagsPattern, '');
      }
      if (!safeEnqueue(controller, encoder.encode(buf))) {
        break;
      }
    }

    buffered.length = 0;
  }

  function startRSCStream(
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    if (startedRSC) {
      return;
    }
    startedRSC = true;
    if (closed) {
      rscStream.cancel().catch(() => {});
      resolveFlightDataPromise();
      return;
    }
    writeRSCStream(
      rscStream,
      chunk => safeEnqueue(controller, chunk),
      reader => {
        activeRSCReader = reader;
      },
    )
      .catch(err => {
        if (!closed) {
          try {
            controller.error(err);
          } catch {
            // Stream was already closed or cancelled.
          }
        }
      })
      .then(() => resolveFlightDataPromise());
  }

  const cancelAll = (reason?: unknown) => {
    closed = true;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    buffered.length = 0;
    if (activeRSCReader) {
      const reader = activeRSCReader;
      activeRSCReader = null;
      reader.cancel(reason).catch(() => {});
    } else {
      rscStream.cancel(reason).catch(() => {});
    }
    resolveFlightDataPromise();
  };

  const transformer: Transformer<Uint8Array, Uint8Array> & {
    cancel?: (reason?: unknown) => void;
  } = {
    transform(
      chunk: Uint8Array,
      controller: TransformStreamDefaultController<Uint8Array>,
    ) {
      if (closed) {
        return;
      }
      buffered.push(chunk);
      if (timeout) {
        return;
      }

      timeout = setTimeout(() => {
        flushBufferedChunks(controller);
        startRSCStream(controller);
      }, 0);
    },
    async flush(controller: TransformStreamDefaultController<Uint8Array>) {
      if (timeout) {
        clearTimeout(timeout);
        flushBufferedChunks(controller);
      }
      startRSCStream(controller);
      await flightDataPromise;
      if (!closed && injectClosingTags) {
        safeEnqueue(controller, encoder.encode('</body></html>'));
      }
      closed = true;
    },
    cancel(reason?: unknown) {
      cancelAll(reason);
    },
  };

  const inner = new TransformStream<Uint8Array, Uint8Array>(transformer);
  let innerReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      innerReader ??= inner.readable.getReader();
      const { done, value } = await innerReader.read();
      if (done) {
        innerReader.releaseLock();
        innerReader = null;
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    async cancel(reason) {
      // Unblock `flush()` awaiting `flightDataPromise` BEFORE cancelling `innerReader`,
      // because WHATWG TransformStream waits for in-flight `flush()` before running `transformer.cancel`.
      cancelAll(reason);
      if (innerReader) {
        const reader = innerReader;
        innerReader = null;
        await reader.cancel(reason).catch(() => {});
        reader.releaseLock();
      } else {
        await inner.readable.cancel(reason).catch(() => {});
      }
    },
  });

  return { writable: inner.writable, readable };
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x2000;
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(
      offset,
      Math.min(offset + CHUNK_SIZE, bytes.byteLength),
    );
    let part = '';
    for (let i = 0; i < slice.byteLength; i++) {
      part += String.fromCharCode(slice[i]);
    }
    binary += part;
  }
  return btoa(binary);
}

async function writeRSCStream(
  rscStream: ReadableStream,
  enqueue: (chunk: Uint8Array) => boolean,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array> | null) => void,
): Promise<void> {
  // Decode each raw chunk independently with `ignoreBOM: true`: stream chunk
  // boundaries are arbitrary, so a leading 0xEF 0xBB 0xBF must be preserved
  // verbatim, and a split multi-byte UTF-8 sequence must never be dropped into
  // a stateful decoder buffer when the next chunk falls back to base64.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const reader = rscStream.getReader();
  onReader?.(reader);
  try {
    while (true) {
      const { done, value: chunk } = await reader.read();
      if (done) {
        break;
      }
      // Try decoding the raw chunk as strict standalone UTF-8.
      // If that fails (binary RSC rows or split multi-byte UTF-8), encode the exact raw bytes as base64.
      let ok = true;
      try {
        ok = writeChunk(JSON.stringify(decoder.decode(chunk)), enqueue);
      } catch {
        const base64 = JSON.stringify(bytesToBase64(chunk));
        ok = writeChunk(
          `Uint8Array.from(atob(${base64}), m => m.codePointAt(0))`,
          enqueue,
        );
      }
      if (!ok) {
        await reader.cancel().catch(() => {});
        return;
      }
    }
  } finally {
    onReader?.(null);
    reader.releaseLock();
  }
}

function writeChunk(
  chunk: string,
  enqueue: (chunk: Uint8Array) => boolean,
): boolean {
  return enqueue(
    encoder.encode(
      `<script>${escapeScript(`(self.__FLIGHT_DATA||=[]).push(${chunk})`)}</script>`,
    ),
  );
}

// Escape closing script tags and HTML comments in JS content.
// https://www.w3.org/TR/html52/semantics-scripting.html#restrictions-for-contents-of-script-elements
// Avoid replacing </script with <\/script as it would break the following valid JS: 0</script/ (i.e. regexp literal).
// Instead, escape the s character.
function escapeScript(script: string): string {
  return script.replace(/<!--/g, '<\\!--').replace(/<\/(script)/gi, '</\\$1');
}

/**
 * Inject CSS link tags into HTML stream before closing head tag
 */
export function injectCSS(
  cssFiles: string[],
  {
    injectClosingTags = true,
  }: {
    injectClosingTags?: boolean;
  } = {},
): TransformStream {
  if (cssFiles.length === 0) {
    // Return a pass-through stream if no CSS files
    return new TransformStream({
      transform(chunk, controller) {
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (injectClosingTags) {
          controller.enqueue(encoder.encode('</body></html>'));
        }
      },
    });
  }

  const decoder = new TextDecoder();
  const headTrailer = '</head>';

  // Buffer all HTML chunks enqueued during the current tick of the event loop (roughly)
  // and write them to the output stream all at once. This ensures that we don't generate
  // invalid HTML by injecting CSS in between two partial chunks of HTML.
  const buffered: Uint8Array[] = [];
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let cssInjected = false;
  let closed = false;

  const cssLinks = cssFiles
    .map(css => `<link href="${css}" rel="stylesheet" />`)
    .join('');

  function safeEnqueue(
    controller: TransformStreamDefaultController<Uint8Array>,
    chunk: Uint8Array,
  ): boolean {
    if (closed) {
      return false;
    }
    try {
      controller.enqueue(chunk);
      return true;
    } catch {
      closed = true;
      return false;
    }
  }

  function flushBufferedChunks(
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    timeout = null;
    if (closed) {
      buffered.length = 0;
      return;
    }
    for (const chunk of buffered) {
      let buf = decoder.decode(chunk);

      // Try to inject CSS before </head> first
      if (!cssInjected && buf.includes(headTrailer)) {
        buf = buf.replace(headTrailer, `${cssLinks}${headTrailer}`);
        cssInjected = true;
      }

      if (!safeEnqueue(controller, encoder.encode(buf))) {
        break;
      }
    }

    buffered.length = 0;
  }

  const transformer: Transformer<Uint8Array, Uint8Array> & {
    cancel?: (reason?: unknown) => void;
  } = {
    transform(
      chunk: Uint8Array,
      controller: TransformStreamDefaultController<Uint8Array>,
    ) {
      if (closed) {
        return;
      }
      buffered.push(chunk);
      if (timeout) {
        return;
      }

      timeout = setTimeout(() => {
        flushBufferedChunks(controller);
      }, 0);
    },
    async flush(controller: TransformStreamDefaultController<Uint8Array>) {
      if (timeout) {
        clearTimeout(timeout);
        flushBufferedChunks(controller);
      }

      // If CSS hasn't been injected yet, inject it before closing tags
      if (!closed && !cssInjected) {
        safeEnqueue(controller, encoder.encode(cssLinks));
      }

      if (!closed && injectClosingTags) {
        safeEnqueue(controller, encoder.encode('</body></html>'));
      }
      closed = true;
    },
    cancel() {
      closed = true;
      if (timeout) {
        clearTimeout(timeout);
        timeout = null;
      }
      buffered.length = 0;
    },
  };

  return new TransformStream(transformer);
}
