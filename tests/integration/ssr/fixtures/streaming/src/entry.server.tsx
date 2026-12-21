import {
  type HandleRequest,
  createRequestHandler,
  renderStreaming,
} from '@modern-js/runtime/ssr/server';

const useRequestReadiness = true;

const handleRequest: HandleRequest = async (request, ServerRoot, options) => {
  const renderRequest = new Request(request);
  if (!useRequestReadiness) {
    renderRequest.headers.delete('x-should-stream-all');
    renderRequest.headers.set('user-agent', 'Mozilla/5.0 Chrome/148.0.0.0');
  }
  const stream = await renderStreaming(renderRequest, <ServerRoot />, options);

  return new Response(stream, {
    headers: {
      'x-custom-key': '123',
    },
  });
};

export default createRequestHandler(handleRequest);
