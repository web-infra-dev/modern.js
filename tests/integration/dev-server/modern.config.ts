import type { AppTools, CliPlugin } from '@modern-js/app-tools';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

const plugin = (): CliPlugin<AppTools> => {
  return {
    name: 'test',

    setup(api) {
      api.config(() => {
        return {
          dev: {
            setupMiddlewares: [
              (middlewares, _) => {
                middlewares.push((req, res, next) => {
                  res.setHeader('x-plugin', 'test-plugin');
                  next();
                });
              },
            ],
          },
        };
      });
    },
  };
};

const corsOptions = {
  origin: [
    'http://example.com',
    process.env.MODERN_TEST_ALLOWED_ORIGIN || 'http://localhost:3000',
  ],
};
const testDeepLinks = process.env.MODERN_TEST_DEEP_LINKS === '1';

export default applyBaseConfig({
  plugins: [plugin()],
  html: { title: 'Dev server test application' },
  // A root entry would also serve /a and /b without historyApiFallback.
  server: { routes: testDeepLinks ? { index: '/entry' } : undefined },
  dev: {
    ...(process.env.MODERN_TEST_MOCK_DIR && {
      mockDir: process.env.MODERN_TEST_MOCK_DIR,
    }),
    server: {
      cors: corsOptions,
      headers:
        process.env.MODERN_TEST_NO_HEADERS === '1'
          ? undefined
          : { 'X-Server-Header': 'test-server-header' },
      historyApiFallback: testDeepLinks
        ? { index: '/html/index/index.html' }
        : true,
    },
    setupMiddlewares: [
      (middlewares, _) => {
        middlewares.push((req, res, next) => {
          res.setHeader('x-config', 'test-config');
          if (req.method === 'POST' && req.url === '/api/cors') {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ result: 'ok' }));
            return;
          }
          next();
        });

        middlewares.push((req, res, next) => {
          res.setHeader('x-push-middleware', 'test-middleware');
          return next();
        });

        middlewares.unshift((req, res, next) => {
          res.setHeader('x-unshift-middleware', 'test-middleware');
          if (req.url === '/middleware-stop') {
            res.end('handled before app');
            return;
          }
          return next();
        });
      },
    ],
  },
});
