import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from '@rstest/core';
import { createBridgeServiceHandler } from '@module-federation/bridge-react/service-node';
import {
  closeTestServers,
  createIngressContext,
  createServiceManifest,
  createServiceRequestBody,
  SERVICE_PROTOCOL as protocol,
  startTestHttpServer,
} from '../../tests/helpers/serviceTestUtils';
import { createBridgeServiceIngressMiddleware } from './service';

const DYNAMIC_SERVICE_REMOTES_SYMBOL = Symbol.for(
  'modern-js.mf.discovery.service-remotes',
);
const servers: Server[] = [];

afterEach(async () => {
  delete (globalThis as Record<symbol, unknown>)[
    DYNAMIC_SERVICE_REMOTES_SYMBOL
  ];
  await closeTestServers(servers);
});

describe('dynamic Service App ingress admission', () => {
  it('rejects unknown modules, proxies committed dynamically discovered Service Apps, and follows updated entries', async () => {
    let serviceOrigin = '';
    const makeHandler = (label: string, buildVersion: string) =>
      createBridgeServiceHandler({
        buildVersion: () => buildVersion,
        async render() {
          return {
            protocol,
            hydration: 'progressive' as const,
            abort() {},
            messages: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: 'html' as const,
                  html: `<div>${label}</div>`,
                });
                controller.enqueue({
                  type: 'ready' as const,
                  snapshot: { label },
                });
                controller.enqueue({ type: 'done' as const });
                controller.close();
              },
            }),
            stylesheets: [],
          };
        },
      });
    const handlerV1 = makeHandler('DynamicServiceV1', 'shop-build-1');
    const handlerV2 = makeHandler('DynamicServiceV2', 'shop-build-2');

    const { origin } = await startTestHttpServer(servers, async (req, res) => {
      if (
        req.url === '/shop-v1/mf-manifest.json' ||
        req.url === '/shop-v2/mf-manifest.json'
      ) {
        const isV2 = req.url.includes('shop-v2');
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(
            createServiceManifest({
              name: 'shop',
              buildVersion: isV2 ? 'shop-build-2' : 'shop-build-1',
              publicPath: `${serviceOrigin}/${isV2 ? 'shop-v2' : 'shop-v1'}/`,
              serviceBaseUrl: serviceOrigin,
              exposes: [
                {
                  id: 'shop:App',
                  name: 'App',
                  path: './App',
                  render: 'bridge',
                  servicePath: isV2
                    ? '__service/shop-v2/App'
                    : '__service/shop-v1/App',
                  assets: {
                    js: { sync: [], async: [] },
                    css: { sync: [], async: [] },
                  },
                },
              ],
            }),
          ),
        );
        return;
      }
      if (
        (req.url === '/__service/shop-v1/App' ||
          req.url === '/__service/shop-v2/App') &&
        req.method === 'POST'
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const activeHandler = req.url.includes('shop-v2')
          ? handlerV2
          : handlerV1;
        const response = await activeHandler(
          new Request(`${serviceOrigin}${req.url}`, {
            method: 'POST',
            headers: req.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          }),
        );
        res.statusCode = response.status;
        response.headers.forEach((value, key) => res.setHeader(key, value));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    serviceOrigin = origin;

    const middleware = createBridgeServiceIngressMiddleware(
      {},
      {
        name: 'portal',
        remotes: [],
        allowDynamicRemotes: true,
      },
    );

    const makeContext = (moduleId: string) =>
      createIngressContext(
        `http://portal.test/_modern/mf/service/${encodeURIComponent(moduleId)}`,
        createServiceRequestBody({
          instanceId: 'shop-1',
          identifierPrefix: 'shop-',
          moduleName: moduleId,
          basename: '/shop',
          url: 'http://portal.test/shop/item',
        }),
      );

    try {
      const rejected = await middleware(
        makeContext('unknown/App'),
        async () => {},
      );
      expect(rejected?.status).toBe(400);
      expect(await rejected?.text()).toContain('Unconfigured Service remote');

      const dynamicMap = new Map([
        [
          'shop',
          { name: 'shop', entry: `${serviceOrigin}/shop-v1/mf-manifest.json` },
        ],
      ]);
      (globalThis as Record<symbol, unknown>)[DYNAMIC_SERVICE_REMOTES_SYMBOL] =
        dynamicMap;

      const admittedV1 = await middleware(
        makeContext('shop/App'),
        async () => {},
      );
      expect(admittedV1?.status).toBe(200);
      expect(await admittedV1!.text()).toContain('DynamicServiceV1');

      dynamicMap.set('shop', {
        name: 'shop',
        entry: `${serviceOrigin}/shop-v2/mf-manifest.json`,
      });
      const admittedV2 = await middleware(
        makeContext('shop/App'),
        async () => {},
      );
      expect(admittedV2?.status).toBe(200);
      expect(await admittedV2!.text()).toContain('DynamicServiceV2');
    } finally {
      await middleware.dispose();
    }
  });
});
