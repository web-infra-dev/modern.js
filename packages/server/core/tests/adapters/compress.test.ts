import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ServerRoute } from '@modern-js/types';
import { fs } from '@modern-js/utils';
import {
  type CompressEncoding,
  type MiddlewareObj,
  type ServerNormalizedConfig,
  createServerBase,
  injectConfigMiddlewarePlugin,
} from '../../src';
import { compressPlugin, serverStaticPlugin } from '../../src/adapters/node';
import { getDefaultAppContext, getDefaultConfig } from '../helpers';

const html = `<!doctype html><html><body>${'<p>hello</p>'.repeat(200)}</body></html>`;
const js = 'console.log("hello");\n'.repeat(200);
const robots = 'robots\n'.repeat(400);
const png = 'x'.repeat(4096);

const decode = (encoding: string | null, data: Buffer) => {
  if (encoding === 'br') {
    return zlib.brotliDecompressSync(data);
  }
  return encoding === 'gzip' ? zlib.gunzipSync(data) : data;
};

const readBody = async (res: Response) =>
  decode(
    res.headers.get('content-encoding'),
    Buffer.from(await res.arrayBuffer()),
  ).toString();

const routes: ServerRoute[] = [
  { urlPath: '/robots.txt', entryPath: 'public/robots.txt', isSSR: false },
  {
    urlPath: '/pre.js',
    entryPath: 'public/pre.js',
    isSSR: false,
    responseHeaders: { 'Content-Encoding': 'gzip' },
  },
  {
    urlPath: '/cors.js',
    entryPath: 'public/cors.js',
    isSSR: false,
    responseHeaders: { Vary: 'Origin' },
  },
  {
    urlPath: '/tagged.js',
    entryPath: 'public/cors.js',
    isSSR: false,
    responseHeaders: { ETag: '"tagged"' },
  },
];

let pwd: string;

beforeAll(async () => {
  pwd = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-compress-'));
  for (const name of ['main', 'cached', 'head']) {
    await fs.outputFile(path.join(pwd, `static/js/${name}.js`), js);
  }
  await fs.outputFile(path.join(pwd, 'static/js/tiny.js'), 'tiny');
  await fs.outputFile(path.join(pwd, 'static/image/a.png'), png);
  await fs.outputFile(path.join(pwd, 'public/robots.txt'), robots);
  await fs.outputFile(path.join(pwd, 'public/pre.js'), zlib.gzipSync(js));
  await fs.outputFile(path.join(pwd, 'public/cors.js'), js);
});

afterAll(async () => {
  await fs.remove(pwd);
});

beforeEach(() => {
  rstest.stubEnv('NODE_ENV', 'production');
});

afterEach(() => {
  rstest.unstubAllEnvs();
});

const createApp = async ({
  compress,
  enabledByDefault = true,
  middlewares = [],
}: {
  compress?: ServerNormalizedConfig['compress'];
  enabledByDefault?: boolean;
  /** Run between the compress and static middlewares. */
  middlewares?: MiddlewareObj[];
} = {}) => {
  const app = createServerBase({
    pwd,
    routes,
    config: { ...getDefaultConfig(), server: { compress } },
    appContext: getDefaultAppContext(),
  });
  app.addPlugins([
    compressPlugin({ enabledByDefault }),
    injectConfigMiddlewarePlugin(middlewares),
    serverStaticPlugin(),
  ]);
  await app.init();
  app.get('/page', c => c.html(html, 200, { ETag: '"page"' }));
  app.get('/api', c => c.json({ html }));
  return app;
};

describe('Accept-Encoding negotiation', () => {
  it.each<[string | undefined, CompressEncoding[] | undefined, string | null]>([
    // The first encoding in server preference order.
    ['gzip, deflate, br', undefined, 'br'],
    ['gzip, deflate', undefined, 'gzip'],
    ['br, gzip', ['gzip', 'br'], 'gzip'],
    // Quality values and wildcards.
    ['br;q=0, gzip;q=0.5', undefined, 'gzip'],
    ['*', undefined, 'br'],
    ['*;q=0, gzip', undefined, 'gzip'],
    // Whitespace around the parameters.
    ['br ;q=0, *;q=1', undefined, 'gzip'],
    ['gzip ; q = 0.5', undefined, 'gzip'],
    ['identity', undefined, null],
    [undefined, undefined, null],
  ])(
    'should answer Accept-Encoding %j with encodings %j by %j',
    async (acceptEncoding, encodings, expected) => {
      const app = await createApp({
        compress: encodings ? { encodings } : undefined,
      });
      const res = await app.request('/static/js/main.js', {
        headers:
          acceptEncoding === undefined
            ? {}
            : { 'Accept-Encoding': acceptEncoding },
      });
      expect(res.headers.get('content-encoding')).toBe(expected);
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(await readBody(res)).toBe(js);
    },
  );
});

describe('server.compress', () => {
  const main = '/static/js/main.js';
  const tiny = '/static/js/tiny.js';
  const contents: Record<string, string> = {
    [main]: js,
    [tiny]: 'tiny',
    '/static/image/a.png': png,
  };

  it.each<
    [
      string,
      {
        env?: string;
        compress?: ServerNormalizedConfig['compress'];
        enabledByDefault?: boolean;
        pathname?: string;
      },
      string | null,
    ]
  >([
    ['should be enabled by default', {}, 'br'],
    [
      'should be disabled by default where the server does not enable it',
      { enabledByDefault: false },
      null,
    ],
    ['should be disabled by false', { compress: false }, null],
    [
      'should be enabled by true',
      { compress: true, enabledByDefault: false },
      'br',
    ],
    [
      'should be disabled in development',
      { env: 'development', compress: true },
      null,
    ],
    [
      'should use the configured encodings',
      { compress: { encodings: ['gzip'] } },
      'gzip',
    ],
    [
      'should use the default encodings for an empty list',
      { compress: { encodings: [] }, enabledByDefault: false },
      'br',
    ],
    ['should skip files below the default threshold', { pathname: tiny }, null],
    [
      'should use the configured threshold',
      { compress: { threshold: 0 }, pathname: tiny },
      'br',
    ],
    [
      'should skip files below a configured threshold',
      { compress: { threshold: 1024 * 1024 } },
      null,
    ],
    [
      'should skip files that are not compressible',
      { pathname: '/static/image/a.png' },
      null,
    ],
  ])(
    '%s',
    async (
      _,
      { env, compress, enabledByDefault, pathname = main },
      expected,
    ) => {
      if (env) {
        rstest.stubEnv('NODE_ENV', env);
      }
      const app = await createApp({ compress, enabledByDefault });
      const res = await app.request(pathname, {
        headers: { 'Accept-Encoding': 'br, gzip' },
      });
      expect(res.headers.get('content-encoding')).toBe(expected);
      expect(res.headers.get('vary')).toBe(expected && 'Accept-Encoding');
      expect(await readBody(res)).toBe(contents[pathname]);
    },
  );
});

describe('static file compression', () => {
  it('should leave responses that are not static files unchanged', async () => {
    const app = await createApp();
    for (const pathname of ['/page', '/api']) {
      const res = await app.request(pathname, {
        headers: { 'Accept-Encoding': 'br, gzip' },
      });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('vary')).toBeNull();
    }
    const page = await app.request('/page', {
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(page.headers.get('etag')).toBe('"page"');
    expect(await page.text()).toBe(html);
  });

  it.each(['br', 'gzip'])(
    'should serve compressed static files with %s',
    async encoding => {
      const app = await createApp();
      const res = await app.request('/static/js/main.js', {
        headers: { 'Accept-Encoding': encoding },
      });
      const body = Buffer.from(await res.arrayBuffer());
      expect(res.headers.get('content-encoding')).toBe(encoding);
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(res.headers.get('content-length')).toBe(String(body.byteLength));
      expect(body.byteLength).toBeLessThan(js.length);
      expect(decode(encoding, body).toString()).toBe(js);

      const publicRes = await app.request('/robots.txt', {
        headers: { 'Accept-Encoding': encoding },
      });
      expect(publicRes.headers.get('content-encoding')).toBe(encoding);
      expect(await readBody(publicRes)).toBe(robots);
    },
  );

  it('should compress a static file only once', async () => {
    const app = await createApp();
    const brotli = rstest.spyOn(zlib, 'brotliCompress');
    const request = () =>
      app.request('/static/js/cached.js', {
        headers: { 'Accept-Encoding': 'br' },
      });
    const responses = [...(await Promise.all([request(), request()]))];
    responses.push(await request());
    const bodies = await Promise.all(
      responses.map(async res => Buffer.from(await res.arrayBuffer())),
    );
    expect(brotli).toHaveBeenCalledTimes(1);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(decode('br', bodies[0]).toString()).toBe(js);
    brotli.mockRestore();
  });

  it('should compress a file again after it leaves the cache', async () => {
    // The cache holds up to 64 MiB of files and their compressed content.
    const large = Buffer.alloc(33 * 1024 * 1024, 'console.log(1);\n');
    for (const name of ['large1', 'large2']) {
      await fs.outputFile(path.join(pwd, `static/js/${name}.js`), large);
    }
    const app = await createApp();
    const gzip = rstest.spyOn(zlib, 'gzip');
    for (const name of ['large1', 'large2', 'large1']) {
      const res = await app.request(`/static/js/${name}.js`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      expect(res.headers.get('content-encoding')).toBe('gzip');
      const body = zlib.gunzipSync(Buffer.from(await res.arrayBuffer()));
      // `toEqual` would compare every byte as an object key.
      expect(body.equals(large)).toBe(true);
    }
    expect(gzip).toHaveBeenCalledTimes(3);
    gzip.mockRestore();
  });

  it('should not compress static files for HEAD requests', async () => {
    const brotli = rstest.spyOn(zlib, 'brotliCompress');
    const app = await createApp();
    const res = await app.request('/static/js/head.js', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    expect(brotli).not.toHaveBeenCalled();
    brotli.mockRestore();
  });

  it.each(['before', 'after'])(
    'should respect no-transform set by a middleware %s await next()',
    async when => {
      const app = await createApp({
        middlewares: [
          {
            name: 'no-transform',
            handler: async (c, next) => {
              if (when === 'before') {
                c.header('Cache-Control', 'no-transform');
              }
              await next();
              if (when === 'after') {
                c.res.headers.set('Cache-Control', 'no-transform');
              }
            },
          },
        ],
      });
      const res = await app.request('/static/js/main.js', {
        headers: { 'Accept-Encoding': 'br' },
      });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(await res.text()).toBe(js);
    },
  );

  it('should add vary to the uncompressed variant of a static file', async () => {
    const app = await createApp();
    const variants: Record<string, string>[] = [
      {},
      { 'Accept-Encoding': 'identity' },
    ];
    for (const headers of variants) {
      const res = await app.request('/static/js/main.js', { headers });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(await res.text()).toBe(js);
    }
  });

  it('should add vary to a 304 response for a static file', async () => {
    const app = await createApp();
    for (const pathname of ['/static/js/main.js', '/robots.txt']) {
      const first = await app.request(pathname, {
        headers: { 'Accept-Encoding': 'br' },
      });
      const res = await app.request(pathname, {
        headers: {
          'Accept-Encoding': 'br',
          'If-None-Match': first.headers.get('etag')!,
        },
      });
      expect(res.status).toBe(304);
      expect(res.headers.get('vary')).toBe('Accept-Encoding');
      expect(res.headers.get('content-encoding')).toBeNull();
    }
    const tiny = await app.request('/static/js/tiny.js');
    const notModified = await app.request('/static/js/tiny.js', {
      headers: { 'If-None-Match': tiny.headers.get('etag')! },
    });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('vary')).toBeNull();
  });

  it('should not compress a static file whose body a middleware replaced', async () => {
    const app = await createApp({
      middlewares: [
        {
          name: 'replace-body',
          handler: async (c, next) => {
            await next();
            c.res = new Response(`${await c.res.text()}// changed`, c.res);
          },
        },
      ],
    });
    const res = await app.request('/static/js/main.js', {
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
    expect(await res.text()).toBe(`${js}// changed`);
  });

  it('should send files a route marks as encoded as they are', async () => {
    const app = await createApp();
    const res = await app.request('/pre.js', {
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(
      zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString(),
    ).toBe(js);
  });

  it("should keep the route's Vary header", async () => {
    const app = await createApp();
    const res = await app.request('/cors.js', {
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(res.headers.get('content-encoding')).toBe('br');
    expect(res.headers.get('vary')).toBe('Origin, Accept-Encoding');
  });

  it("should weaken the route's strong ETag of a compressed file", async () => {
    const app = await createApp();
    const compressed = await app.request('/tagged.js', {
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(compressed.headers.get('content-encoding')).toBe('br');
    expect(compressed.headers.get('etag')).toBe('W/"tagged"');
    const identity = await app.request('/tagged.js');
    expect(identity.headers.get('content-encoding')).toBeNull();
    expect(identity.headers.get('etag')).toBe('"tagged"');
  });
});
