export { renderToReadableStream } from 'react-server-dom-rspack/server.edge';
import {
  decodeReply,
  loadServerAction,
  renderToReadableStream,
} from 'react-server-dom-rspack/server.edge';
export { createFromReadableStream } from 'react-server-dom-rspack/client.edge';
export {
  registerClientReference,
  registerServerReference,
} from 'react-server-dom-rspack/server.edge';

declare const RSPACK_RSC_MANIFEST:
  | {
      moduleLoading?: {
        prefix: string;
        crossOrigin?: string | null;
      };
      [key: string]: unknown;
    }
  | undefined;

export type RenderRscModuleLoading = {
  prefix: string;
  crossOrigin?: string | null;
};

export type RenderRscOptions = {
  element: React.ReactElement;
  /** Override `__rspack_rsc_manifest__.moduleLoading` for this Flight stream (e.g. Producer absolute asset prefix). */
  moduleLoading?: RenderRscModuleLoading;
  identifierPrefix?: string;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
};

function getRspackRscManifest() {
  try {
    return RSPACK_RSC_MANIFEST;
  } catch {
    return (
      globalThis as { __rspack_rsc_manifest__?: typeof RSPACK_RSC_MANIFEST }
    ).__rspack_rsc_manifest__;
  }
}

export const renderRsc = (options: RenderRscOptions) => {
  const { element, moduleLoading, ...streamOptions } = options;
  const manifest = getRspackRscManifest();
  const previousModuleLoading = manifest?.moduleLoading;
  if (manifest && moduleLoading) {
    manifest.moduleLoading = moduleLoading;
  }
  try {
    const readable = renderToReadableStream(
      element,
      Object.keys(streamOptions).length ? streamOptions : undefined,
    );
    return readable;
  } finally {
    if (manifest && moduleLoading) {
      manifest.moduleLoading = previousModuleLoading;
    }
  }
};

export const handleAction = async (req: Request) => {
  try {
    const serverReference = req.headers.get('x-rsc-action');
    if (!serverReference) {
      return new Response('Cannot find server reference', { status: 404 });
    }

    const action = loadServerAction(serverReference);
    if (typeof action !== 'function') {
      console.error(
        '[RSC] Invalid action: server reference is not a function, serverReference:',
        serverReference,
      );
      return new Response('Invalid action', { status: 400 });
    }

    const contentType = req.headers.get('content-type');

    let args;
    try {
      if (contentType?.includes('multipart/form-data')) {
        const formData = await req.formData();
        args = await decodeReply(formData);
      } else {
        const text = await req.text();
        args = await decodeReply(text);
      }
    } catch (error) {
      console.error(
        '[RSC] Failed to decode request arguments, error:',
        error instanceof Error ? error.message : String(error),
        'contentType:',
        contentType || 'unknown',
      );
      return new Response('Failed to decode request arguments', {
        status: 400,
      });
    }

    // Handle both sync and async actions
    const result = await Promise.resolve(action.apply(null, args));
    const stream = renderRsc({
      element: result,
    });

    const response = new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/html',
      },
    });

    return response;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : undefined;
    console.error(
      '[RSC] Error handling server action, error:',
      errorMessage,
      errorStack ? `\n${errorStack}` : '',
    );
    return new Response('Internal server error', { status: 500 });
  }
};
