import {
  type MiddlewareHandler,
  type MonitorEvent,
  defineServerConfig,
} from '@modern-js/server-runtime';
import { value } from '@shared/repro';
import plugin1 from './plugins/serverPlugin';

const timing: MiddlewareHandler = async (c, next) => {
  // The root SPA and the parameterized entry can match the same URL.
  // Render the entry selected by the server route middleware.
  c.set('matchEntryName', c.get('route').entryName);
  const start = Date.now();
  const auth = c.req.query('auth');
  if (auth) {
    return c.redirect('/login');
  }
  await next();

  const end = Date.now();

  c.res.headers.set('server-timing', `render; dur=${end - start}`);
};

const requestTiming: MiddlewareHandler = async (c, next) => {
  const start = Date.now();

  await next();

  const end = Date.now();
  const message = c.get('message');

  c.res.headers.set('x-middleware', `request; dur=${end - start}`);
  c.res.headers.set('x-message', message);
};

const reportMonitorEvents: MiddlewareHandler = async (c, next) => {
  if (!c.req.path.startsWith('/monitors')) {
    return next();
  }
  const events = new Set<string>();
  c.get('monitors').push((event: MonitorEvent) => {
    if (event.type === 'log' && event.payload.message.startsWith('report:')) {
      events.add(event.payload.message.slice('report:'.length));
    }
  });
  await next();
  if (events.size > 0) {
    c.res.headers.set('x-monitor-events', [...events].sort().join(', '));
  }
};

export default defineServerConfig({
  middlewares: [
    { name: 'report-monitor-events', handler: reportMonitorEvents },
    {
      name: 'options-handler',
      method: 'options',
      path: '/api/options',
      handler: async c => {
        c.res.headers.set('x-options-handler', 'ok');
        return c.body(null, 204);
      },
    },
    {
      // Set before the static file is served, so the static cache policy
      // must keep it.
      name: 'static-cache-control',
      path: '/no-store.txt',
      handler: async (c, next) => {
        c.header('Cache-Control', 'private, no-store');
        await next();
      },
    },
    {
      name: 'set-message',
      handler: async (c, next) => {
        c.set('message', value);
        await next();
      },
    },
    {
      name: 'request-timing',
      handler: requestTiming,
    },
  ],
  renderMiddlewares: [
    {
      name: 'render-timing',
      handler: timing,
    },
  ],
  plugins: [plugin1()],
});
