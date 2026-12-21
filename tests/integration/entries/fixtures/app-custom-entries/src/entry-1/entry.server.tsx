import {
  type HandleRequest,
  createRequestHandler,
  renderString,
} from '@modern-js/runtime/ssr/server';

const handleRequest: HandleRequest = async (request, ServerRoot, options) => {
  const body = await renderString(request, <ServerRoot />, options);
  const newBody = body.replace(
    /<body\b[^>]*>/i,
    opening => `${opening}<aside>custom entry-1-server</aside>`,
  );
  return new Response(newBody, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
    },
  });
};

export default createRequestHandler(handleRequest);
