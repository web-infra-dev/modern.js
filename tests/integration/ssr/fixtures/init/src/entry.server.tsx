import {
  type HandleRequest,
  createRequestHandler,
  renderString,
} from '@modern-js/runtime/ssr/server';

const handleRequest: HandleRequest = async (request, ServerRoot, options) => {
  const html = await renderString(request, <ServerRoot />, options);

  const newHtml = html.replace(
    '</body>',
    '<aside aria-label="Account help">Account support</aside></body>',
  );

  return new Response(newHtml, {
    headers: {
      'x-custom-value': 'abc',
    },
  });
};

export default createRequestHandler(handleRequest);
