import {
  type HandleRequest,
  createRequestHandler,
  renderStreaming,
} from '@modern-js/runtime/ssr/server';

const handleRequest: HandleRequest = async (request, ServerRoot, options) => {
  const runtimeContext = (options as any).runtimeContext;
  if (runtimeContext?.ssrContext) {
    runtimeContext.ssrContext.reporter = {
      sessionId: 'inline-session',
      init: () => {},
      reportError: () => {},
      reportTiming: () => {},
      reportInfo: () => {},
      reportWarn: () => {},
    };
  }
  const stream = await renderStreaming(request, <ServerRoot />, options);

  return new Response(stream, {
    headers: {
      'x-custom-key': '123',
    },
  });
};

export default createRequestHandler(handleRequest);
