import type { CacheControl, Container } from '@modern-js/types';
import { createCachedRender } from '../helpers';

class MyContainer implements Container {
  cache: Map<string, string> = new Map();

  async get(key: string) {
    return this.cache.get(key);
  }

  async set(key: string, value: string) {
    this.cache.set(key, value);
    return this;
  }

  async has(key: string) {
    return this.cache.has(key);
  }

  async delete(key: string) {
    return this.cache.delete(key);
  }
}

let elapsed = 0;
beforeEach(() => {
  elapsed = 0;
  const now = Date.now.bind(Date);
  rstest.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
});

afterEach(() => {
  rstest.restoreAllMocks();
});

const strategy: CacheControl = {
  maxAge: 30_000,
  staleWhileRevalidate: 300_000,
};

async function read(response: Response) {
  return [response.headers.get('x-render-cache'), await response.text()];
}

describe.each([
  ['a custom container', () => new MyContainer()],
  ['the default storage', () => undefined],
])('public SSR cache in %s', (_, createContainer) => {
  it('returns cached HTML without rendering again', async () => {
    const page = (n: number) => `Hello_${n} ${'😀'.repeat(30_000)}`;
    let counter = 0;
    const { render } = await createCachedRender(
      { strategy, container: createContainer() },
      async () => {
        // A page of about 120 KB in chunks of different sizes that split an
        // emoji: the bytes must reach every response.
        const html = new TextEncoder().encode(page(counter++));
        return new Response(
          new ReadableStream({
            start(controller) {
              let start = 0;
              for (const end of [2, 20_003, html.byteLength]) {
                controller.enqueue(html.slice(start, end));
                start = end;
              }
              controller.close();
            },
          }),
        );
      },
    );
    const req = new Request('http://localhost/a');

    expect(await read(await render(req))).toEqual(['miss', page(0)]);
    await expect
      .poll(async () => read(await render(req)))
      .toEqual(['hit', page(0)]);
    expect(await read(await render(req))).toEqual(['hit', page(0)]);
    expect(counter).toBe(1);
  });

  it('serves stale HTML while revalidating the cache', async () => {
    let counter = 0;
    const { render } = await createCachedRender(
      { strategy, container: createContainer() },
      async () => new Response(`Hello_${counter++}`),
    );
    const req = new Request('http://localhost/b');
    expect(await (await render(req)).text()).toBe('Hello_0');
    await expect
      .poll(async () => read(await render(req)))
      .toEqual(['hit', 'Hello_0']);

    elapsed += 60_000;
    expect(await read(await render(req))).toEqual(['stale', 'Hello_0']);
    await expect
      .poll(async () => read(await render(req)))
      .toEqual(['hit', 'Hello_1']);
    expect(counter).toBe(2);
  });

  it('renders again after the cache expires', async () => {
    let counter = 0;
    const { render } = await createCachedRender(
      { strategy, container: createContainer() },
      async () => new Response(`Hello_${counter++}`),
    );
    const req = new Request('http://localhost/c');

    for (let i = 0; i < 3; i++) {
      expect(await read(await render(req))).toEqual([
        i === 0 ? 'miss' : 'expired',
        `Hello_${i}`,
      ]);
      await expect
        .poll(async () => read(await render(req)))
        .toEqual(['hit', `Hello_${i}`]);
      elapsed += 400_000;
    }
    expect(counter).toBe(3);
  });
});

describe('public SSR cache', () => {
  it('does not cache HTML that leaves deferred loader data to the browser', async () => {
    const container = new MyContainer();
    const pages = [
      // string SSR with `deferredDataTimeout`: one source was late for this request
      '<script>window._ROUTER_DATA = {"loaderData":{"page":{}},"errors":null,"deferredPending":{"page":["slow"]}}</script>',
      '<script>window._ROUTER_DATA = {"loaderData":{"page":{"slow":"x"}},"errors":null}</script>',
    ];
    let counter = 0;
    const { render } = await createCachedRender(
      { strategy, container },
      async () => new Response(pages[Math.min(counter++, 1)]),
    );
    const req = new Request('http://localhost/d');

    const first = await render(req);
    expect(first.headers.get('x-render-cache')).toBe('miss');
    expect(await first.text()).toBe(pages[0]);

    const second = await render(req);
    expect(second.headers.get('x-render-cache')).toBe('miss');
    expect(await second.text()).toBe(pages[1]);
    await expect.poll(() => container.has('/d')).toBe(true);

    const third = await render(req);
    expect(third.headers.get('x-render-cache')).toBe('hit');
    expect(await third.text()).toBe(pages[1]);
    expect(counter).toBe(2);
  });

  it.each([
    [
      'shares a render with concurrent requests when singleFlight is true',
      '',
      ['miss', 'hit', 'hit'],
    ],
    [
      'never shares HTML that is not cached when singleFlight is true',
      '<meta name="no-ssr-cache">',
      ['miss', 'miss', 'miss'],
    ],
  ])('%s', async (_, meta, cacheStatus) => {
    let counter = 0;
    let finish!: () => void;
    const rendering = new Promise<void>(resolve => {
      finish = resolve;
    });
    const { render } = await createCachedRender(
      {
        strategy: { ...strategy, singleFlight: true },
        container: new MyContainer(),
      },
      async () => {
        const html = `${meta}Hello_${counter++}`;
        await rendering;
        return new Response(html);
      },
    );
    const responses = Promise.all(
      Array.from({ length: 3 }, () =>
        render(new Request('http://localhost/d')),
      ),
    );
    // Let every request reach the cache before the first render finishes.
    await new Promise(resolve => setTimeout(resolve, 0));
    finish();
    // Read no body before every request has its response: a shared render
    // must not wait for its first client to read.
    const results = await Promise.all(
      (await responses).map(async response => [
        response.headers.get('x-render-cache'),
        await response.text(),
      ]),
    );
    const htmls = meta
      ? [0, 1, 2].map(i => `${meta}Hello_${i}`)
      : Array(3).fill('Hello_0');
    expect(results).toEqual(cacheStatus.map((status, i) => [status, htmls[i]]));
    expect(counter).toBe(meta ? 3 : 1);
  });

  it.each([
    ['miss', 'omitted', 0, undefined],
    ['miss', 'false', 0, false],
    ['expired', 'omitted', 400_000, undefined],
    ['expired', 'false', 400_000, false],
  ])(
    'does not share or wait for %s renders when singleFlight is %s',
    async (_, __, expiredAfter, singleFlight) => {
      const container = new MyContainer();
      const first = expiredAfter ? 1 : 0;
      const cacheStatus = expiredAfter ? 'expired' : 'miss';
      let counter = 0;
      let blocked = false;
      let finish!: () => void;
      const rendering = new Promise<void>(resolve => {
        finish = resolve;
      });
      const routeStrategy =
        singleFlight === undefined ? strategy : { ...strategy, singleFlight };
      const { render } = await createCachedRender(
        { strategy: routeStrategy, container },
        async () => {
          const current = counter++;
          const html = `Hello_${current}`;
          // Block only the leader. Other requests must finish independently.
          if (blocked && current === first) await rendering;
          return new Response(html);
        },
      );
      const req = new Request('http://localhost/single-flight-off');

      if (expiredAfter) {
        expect(await read(await render(req))).toEqual(['miss', 'Hello_0']);
        await expect.poll(() => container.has('/single-flight-off')).toBe(true);
        elapsed += expiredAfter;
      }

      blocked = true;
      const leading = render(req);
      await expect.poll(() => counter).toBe(first + 1);
      try {
        // Both followers must return without releasing the leader. A macrotask
        // only yields to their normal promise work, rather than waiting for SSR.
        const followers = await Promise.race([
          Promise.all([render(req), render(req)]),
          new Promise<undefined>(resolve => setTimeout(resolve, 0)),
        ]);
        if (!followers) {
          throw new Error('Followers waited for the leader render');
        }
        expect(await Promise.all(followers.map(read))).toEqual([
          [cacheStatus, `Hello_${first + 1}`],
          [cacheStatus, `Hello_${first + 2}`],
        ]);
      } finally {
        finish();
      }

      expect(await read(await leading)).toEqual([
        cacheStatus,
        `Hello_${first}`,
      ]);
      expect(counter).toBe(first + 3);
    },
  );

  it('stops waiting for a shared render at the configured timeout', async () => {
    let counter = 0;
    const finish: Array<() => void> = [];
    const { render } = await createCachedRender(
      {
        strategy: { ...strategy, singleFlight: { timeout: 100 } },
        container: new MyContainer(),
      },
      async () => {
        const html = `Hello_${counter++}`;
        await new Promise<void>(resolve => finish.push(resolve));
        return new Response(html);
      },
    );
    const req = new Request('http://localhost/single-flight-timeout');

    const first = render(req);
    await expect.poll(() => counter).toBe(1);
    const waiting = render(req);
    try {
      // The second request first joins the render, then starts its own render
      // when the 100 ms wait elapses instead of waiting for the default 5 s.
      await expect.poll(() => counter, { timeout: 1000 }).toBe(2);
    } finally {
      finish.splice(0).forEach(resolve => resolve());
    }

    const responses = await Promise.all([first, waiting]);
    expect(await read(responses[0])).toEqual(['miss', 'Hello_0']);
    expect(await read(responses[1])).toEqual(['miss', 'Hello_1']);
  });

  it.each([
    ['omitted', undefined],
    ['false', false],
    ['true', true],
  ])(
    'keeps stale responses immediate and revalidation deduplicated when singleFlight is %s',
    async (_, singleFlight) => {
      const container = new MyContainer();
      let counter = 0;
      let revalidating = false;
      let finish!: () => void;
      let markStarted!: () => void;
      const rendering = new Promise<void>(resolve => {
        finish = resolve;
      });
      const started = new Promise<void>(resolve => {
        markStarted = resolve;
      });
      const routeStrategy =
        singleFlight === undefined ? strategy : { ...strategy, singleFlight };
      const { render } = await createCachedRender(
        { strategy: routeStrategy, container },
        async () => {
          const html = `Hello_${counter++}`;
          if (revalidating) {
            markStarted();
            await rendering;
          }
          return new Response(html);
        },
      );
      const req = new Request('http://localhost/single-flight-stale');

      expect(await read(await render(req))).toEqual(['miss', 'Hello_0']);
      await expect
        .poll(async () => read(await render(req)))
        .toEqual(['hit', 'Hello_0']);

      elapsed += 60_000;
      revalidating = true;
      const stale = await Promise.all([render(req), render(req)]);
      expect(await Promise.all(stale.map(read))).toEqual([
        ['stale', 'Hello_0'],
        ['stale', 'Hello_0'],
      ]);
      await started;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(counter).toBe(2);

      finish();
      await expect
        .poll(async () => read(await render(req)))
        .toEqual(['hit', 'Hello_1']);
      expect(counter).toBe(2);
    },
  );
});

describe('public SSR cache strategy matching', () => {
  it('uses the first matching pattern, providers and wildcard fallback', async () => {
    const container = new MyContainer();
    const user = { ...strategy, customKey: 'user' };
    const blog = { ...strategy, customKey: 'blog' };
    const other = { ...strategy, customKey: 'other' };
    const getBlog = rstest.fn(() => blog);
    const { render } = await createCachedRender(
      {
        strategy: { '^/user/\\d+$': user, '^/blog': getBlog, '*': other },
        container,
      },
      async req => new Response(new URL(req.url).pathname),
    );

    // Repeated requests also exercise previously compiled patterns.
    for (const cacheStatus of ['miss', 'hit']) {
      for (const [pathname, key] of [
        ['/user/42', 'user'],
        ['/blog/post', 'blog'],
        ['/user/me', 'other'],
      ]) {
        const response = await render(
          new Request(`http://localhost${pathname}`, {
            headers: { 'x-custom': 'strategy' },
          }),
        );
        expect(response.headers.get('x-render-cache')).toBe(cacheStatus);
        expect(await response.text()).toBe(pathname);
        await expect.poll(() => container.has(key)).toBe(true);
      }
    }
    expect(getBlog).toHaveBeenCalledTimes(2);
    expect(getBlog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        url: '/blog/post',
        method: 'GET',
        headers: expect.objectContaining({ 'x-custom': 'strategy' }),
      }),
    );
  });

  it('does not cache a request when no pattern matches', async () => {
    const container = new MyContainer();
    let counter = 0;
    const { render } = await createCachedRender(
      { strategy: { '^/user/\\d+$': strategy }, container },
      async () => new Response(`Hello_${counter++}`),
    );
    for (let i = 0; i < 2; i++) {
      const response = await render(new Request('http://localhost/user/me'));
      expect(response.headers.get('x-render-cache')).toBeNull();
      expect(await response.text()).toBe(`Hello_${i}`);
    }
    expect(container.cache.size).toBe(0);
  });

  it('reports an invalid pattern and falls back to CSR on every request', async () => {
    const requestHandler = rstest.fn(async () => new Response('SSR'));
    const { render, monitors } = await createCachedRender(
      { strategy: { '/user/(': strategy }, container: new MyContainer() },
      requestHandler,
    );
    for (let i = 0; i < 2; i++) {
      const response = await render(new Request('http://localhost/user/1'));
      expect(response.headers.get('x-modern-ssr-fallback')).toBe(
        '1;reason=error',
      );
      expect(response.headers.get('x-modernjs-render')).toBe('client');
      expect(await response.text()).toContain('<body>CSR</body>');
    }
    expect(monitors.error).toHaveBeenCalledTimes(2);
    expect(monitors.error).toHaveBeenCalledWith(
      expect.stringContaining('SSR Error'),
      expect.stringContaining('SyntaxError'),
      '/user/1',
      {},
    );
    expect(requestHandler).not.toHaveBeenCalled();
  });
});
