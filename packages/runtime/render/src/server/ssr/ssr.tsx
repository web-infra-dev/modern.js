import { SSR_HYDRATION_ID_PREFIX } from '@modern-js/utils/universal/constants';
import type { ReactNode } from 'react';
import type { ReactDOMServerReadableStream } from 'react-dom/server';
import { renderToReadableStream } from 'react-dom/server.edge';
import { ServerElementsProvider } from '../../client/index';

declare const RSPACK_RSC_MANIFEST: typeof __rspack_rsc_manifest__;

function CSSLinks({ cssFiles }: { cssFiles: string[] }) {
  if (cssFiles.length === 0) {
    return null;
  }
  return (
    <>
      {cssFiles.map(css => (
        <link key={css} href={css} rel="stylesheet" />
      ))}
    </>
  );
}

type Options = {
  request: Request;
  routes?: unknown[];
} & Parameters<typeof renderToReadableStream>[1];

function wrapStream(
  stream: ReadableStream,
  originalStream: ReactDOMServerReadableStream,
): ReactDOMServerReadableStream {
  // Attach ReactDOMServerReadableStream properties (such as `allReady`) directly
  // onto the native ReadableStream rather than `Object.create(stream)` so V8 /
  // Cloudflare `workerd` brand checks pass when `.getReader()` / `.cancel()` run.
  const target = stream as unknown as Record<string, unknown>;
  for (const prop of Object.keys(originalStream)) {
    if (!(prop in target)) {
      target[prop] =
        originalStream[prop as keyof ReactDOMServerReadableStream];
    }
  }
  if (!('allReady' in target) && originalStream.allReady) {
    target.allReady = originalStream.allReady;
  }
  return target as unknown as ReactDOMServerReadableStream;
}

export const renderSSRStream = async (
  children: React.ReactNode,
  options: Options & { rscRoot: React.ReactElement },
): Promise<ReturnType<typeof renderToReadableStream>> => {
  const { rscRoot, routes } = options;
  const clientManifest = RSPACK_RSC_MANIFEST?.clientManifest;
  const serverConsumerModuleMap = RSPACK_RSC_MANIFEST?.serverConsumerModuleMap;
  const entryCssFiles = RSPACK_RSC_MANIFEST?.entryCssFiles;

  const hasRoutes = Boolean(routes && routes.length > 0);

  if (
    !process.env.MODERN_ENABLE_RSC ||
    !clientManifest ||
    !serverConsumerModuleMap
  ) {
    return renderToReadableStream(children, {
      ...options,
      identifierPrefix: SSR_HYDRATION_ID_PREFIX,
    });
  }

  try {
    const [{ renderRsc }, { createFromReadableStream }, { injectRSCPayload }] =
      await Promise.all([
        import('../rsc/index'),
        import('react-server-dom-rspack/client.edge'),
        import('../../rsc-html-stream/server'),
      ]);

    // Allow render rsc stream from rscRoot, or from element
    const rscStream = await renderRsc({
      element: rscRoot || children,
    });

    const [rscElementStream, rscPayloadStream] = rscStream.tee();

    const elements: Promise<ReactNode[]> =
      createFromReadableStream(rscElementStream);

    // Collect all CSS files from entryCssFiles when there are no routes
    let cssFiles: string[] = [];
    if (!hasRoutes && entryCssFiles) {
      cssFiles = Object.values(entryCssFiles).flat();
    }

    const rootChildren =
      cssFiles.length > 0 ? (
        <>
          {children}
          <CSSLinks cssFiles={cssFiles} />
        </>
      ) : (
        children
      );

    const htmlStream = await renderToReadableStream(
      <ServerElementsProvider elements={elements}>
        {rootChildren}
      </ServerElementsProvider>,
      {
        ...options,
        identifierPrefix: SSR_HYDRATION_ID_PREFIX,
      },
    );

    // Create a pipeline that injects RSC payload.
    // Modern.js wraps the inner React fragment with `shellBefore`/`shellAfter`,
    // so closing `</body></html>` tags belong to the outer shell, not the fragment.
    const stream = htmlStream.pipeThrough(
      injectRSCPayload(rscPayloadStream, {
        injectClosingTags: false,
      }),
    );

    return wrapStream(stream, htmlStream);
  } catch (error) {
    console.error(error);
    throw error;
  }
};
