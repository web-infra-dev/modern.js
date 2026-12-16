import { renderToReadableStream } from 'react-dom/server.edge';
import { createApplicationData } from './data.server';
import type {
  RenderApplicationTreeParams,
  RenderApplicationTreeResult,
} from './renderTree.node';

/** Pure WinterTC Web Stream React renderer for Edge / webworker Service Apps. */
export async function renderApplicationTree({
  element,
  identifierPrefix,
  nonce,
  shellMarker,
  signal,
  work,
  onError,
  getSnapshot,
  dispose,
}: RenderApplicationTreeParams): Promise<RenderApplicationTreeResult> {
  const renderAborter = new AbortController();
  let applicationData: ReturnType<typeof createApplicationData> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let disposed = false;
  let failed = false;
  let fatalError: Error | undefined;

  const safeDispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', onSignalAbort);
    try {
      dispose();
    } catch (error) {
      (onError || console.error)(error);
    }
  };

  const fail = (reason?: unknown) => {
    if (failed) return;
    failed = true;
    const error =
      reason instanceof Error
        ? reason
        : new Error(reason ? String(reason) : 'Application render aborted');
    fatalError = error;
    applicationData?.cancel(error);
    renderAborter.abort(error);
    void reader?.cancel(error).catch(() => {});
    safeDispose();
  };

  const onSignalAbort = () =>
    fail(signal.reason || new Error('Application render aborted'));
  signal.addEventListener('abort', onSignalAbort, { once: true });
  if (signal.aborted) {
    onSignalAbort();
    throw signal.reason || new Error('Application render aborted');
  }

  let reactStream: Awaited<ReturnType<typeof renderToReadableStream>>;
  try {
    reactStream = await renderToReadableStream(element, {
      identifierPrefix,
      nonce,
      signal: renderAborter.signal,
      onError(error: unknown) {
        onError?.(error);
        fail(error);
      },
    });
  } catch (error) {
    fail(error);
    throw error;
  }

  if (failed) {
    void reactStream.cancel(fatalError).catch(() => {});
    throw fatalError;
  }

  if (work) {
    work.track(reactStream.allReady.catch(() => {}));
  }

  try {
    applicationData = createApplicationData(getSnapshot(), work);
  } catch (error) {
    void reactStream.cancel(error).catch(() => {});
    fail(error);
    throw error;
  }

  reader = reactStream.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader!.read();
        if (next.done) {
          reader!.releaseLock();
          safeDispose();
          controller.close();
          return;
        }
        if (failed) {
          controller.error(fatalError);
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        reader?.releaseLock();
        fail(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      fail(reason || new Error('Application stream was cancelled'));
    },
  });

  return {
    stream,
    hydration: {
      snapshot: Promise.resolve(applicationData.snapshot),
      updates: applicationData.updates,
      shellMarker,
    },
    cancel: fail,
  };
}
