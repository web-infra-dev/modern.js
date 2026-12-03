import { PassThrough, Readable, finished } from 'node:stream';
import type React from 'react';
import { renderToPipeableStream } from 'react-dom/server.node';
import { createApplicationData } from './data.server';
import type { ApplicationSnapshot } from './types';

export interface RenderApplicationTreeParams {
  element: React.ReactElement;
  identifierPrefix: string;
  nonce?: string;
  shellMarker: string;
  signal: AbortSignal;
  work?: { track<T>(promise: Promise<T>): Promise<T> };
  onError?: (error: unknown) => void;
  getSnapshot: () => Omit<ApplicationSnapshot, 'pending'>;
  dispose: () => void;
}

export interface RenderApplicationTreeResult {
  stream: ReadableStream<Uint8Array>;
  hydration: {
    snapshot: Promise<ApplicationSnapshot>;
    updates: ReturnType<typeof createApplicationData>['updates'];
    shellMarker: string;
  };
  cancel: (reason?: unknown) => void;
}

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
  let applicationData: ReturnType<typeof createApplicationData> | undefined;
  let result!: RenderApplicationTreeResult;
  const output = new PassThrough();
  if (work) {
    work.track(
      new Promise<void>(resolve => {
        const cleanup = finished(output, () => {
          cleanup();
          resolve();
        });
      }),
    );
  }
  let abortRender: (reason?: unknown) => void = () => {};
  let failed = false;
  const fail = (reason: unknown) => {
    if (failed) return;
    failed = true;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    applicationData?.cancel(error);
    // Close transport before aborting React: abort can synchronously write
    // client-render instructions, which must not escape a cancelled task.
    output.destroy(error);
    abortRender(error);
  };
  const abort = () =>
    fail(signal.reason || new Error('Application render aborted'));
  signal.addEventListener('abort', abort, { once: true });
  output.once('close', () => {
    try {
      dispose();
    } catch (error) {
      (onError || console.error)(error);
    }
    signal.removeEventListener('abort', abort);
    if (!output.writableFinished)
      fail(new Error('Application stream was cancelled'));
  });
  const stream = Readable.toWeb(output) as ReadableStream<Uint8Array>;
  await new Promise<void>((resolve, reject) => {
    const rendered = renderToPipeableStream(element, {
      identifierPrefix,
      nonce,
      onShellReady() {
        try {
          applicationData = createApplicationData(getSnapshot(), work);
          result = {
            stream,
            hydration: {
              snapshot: Promise.resolve(applicationData.snapshot),
              updates: applicationData.updates,
              shellMarker,
            },
            cancel: fail,
          };
          rendered.pipe(output);
          resolve();
        } catch (error) {
          fail(error);
          reject(error);
        }
      },
      onShellError(error) {
        fail(error);
        reject(error);
      },
      onError(error) {
        onError?.(error);
        // Do not publish a successful hydration snapshot after React aborted
        // a boundary; the transport can now apply its failure policy.
        fail(error);
        reject(error);
      },
    });
    abortRender = rendered.abort;
    if (signal.aborted) {
      abort();
      reject(signal.reason);
    }
  });
  return result;
}
