import { defineServerConfig } from '@modern-js/server-runtime';

export default defineServerConfig({
  middlewares: [
    {
      name: 'local-rsdoctor',
      order: 'pre',
      handler: async (c, next) => {
        const ip = c.env.node?.req.socket.remoteAddress;
        const host = new URL(c.req.url).hostname;
        if (
          !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip ?? '') ||
          !['127.0.0.1', '[::1]', 'localhost'].includes(host)
        )
          return c.text('Local demo only', 403);
        await next();
      },
    },
  ],
});
