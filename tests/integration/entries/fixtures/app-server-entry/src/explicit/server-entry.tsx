import {
  type HandleRequest,
  createRequestHandler,
  renderString,
} from '@modern-js/runtime/ssr/server';

export function respondWithNotice(notice: string) {
  const handleRequest: HandleRequest = async (request, ServerRoot, options) => {
    const html = await renderString(request, <ServerRoot />, options);
    return new Response(
      html.replace(
        '</body>',
        `<aside aria-label="Server response">${notice}</aside></body>`,
      ),
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  };
  return createRequestHandler(handleRequest);
}
