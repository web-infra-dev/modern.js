import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it('exposes only createReactRemote from @modern-js/runtime/mf and loads public @modern-js/runtime/mf/discovery in ESM & CJS', async () => {
  const cwd = path.resolve(__dirname, '../host');
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type',
      'module',
      '--eval',
      `import assert from 'node:assert/strict';
      import * as mf from '@modern-js/runtime/mf';
      import * as discovery from '@modern-js/runtime/mf/discovery';
      assert.deepEqual(Object.keys(mf), ['createReactRemote']);
      assert.equal(typeof mf.createReactRemote, 'function');
      assert.equal(typeof discovery.useDiscovery, 'function');
      assert.equal(typeof discovery.createSnapshotExpiredError, 'function');
      assert.equal(typeof discovery.isSnapshotExpiredError, 'function');
      const expired = discovery.createSnapshotExpiredError('expired', { expectedSid: 'a', receivedSid: 'b' });
      assert.equal(discovery.isSnapshotExpiredError(expired), true);`,
    ],
    { cwd },
  );
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type',
      'commonjs',
      '--eval',
      `const assert = require('node:assert/strict');
      const discovery = require('@modern-js/runtime/mf/discovery');
      assert.equal(typeof discovery.useDiscovery, 'function');
      assert.equal(typeof discovery.createSnapshotExpiredError, 'function');
      assert.equal(typeof discovery.isSnapshotExpiredError, 'function');
      const expired = discovery.createSnapshotExpiredError('expired');
      assert.equal(discovery.isSnapshotExpiredError(expired), true);`,
    ],
    { cwd },
  );
  // ESM server discovery provider must share the same React Context identity
  // with CJS consumers calling require('@modern-js/runtime/mf/discovery').useDiscovery().
  await promisify(execFile)(
    process.execPath,
    [
      '--input-type',
      'module',
      '--eval',
      `import assert from 'node:assert/strict';
      import path from 'node:path';
      import { createRequire } from 'node:module';
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { mfDiscoveryPlugin } from '@modern-js/runtime/internal/mf/discovery/server';

      const require = createRequire(path.join(process.cwd(), 'package.json'));
      const cjsDiscovery = require('@modern-js/runtime/mf/discovery');
      const esmDiscovery = await import('@modern-js/runtime/mf/discovery');
      assert.notEqual(cjsDiscovery, esmDiscovery);

      const plugin = mfDiscoveryPlugin({
        resolver: {
          load: async () => ({
            routes: [
              {
                route: '/shop/*',
                moduleName: 'shop',
                expose: './App',
                versionOrUrl: 'https://shop.example/mf-manifest.json',
                discoverChildren: false,
              },
            ],
          }),
        },
      });
      let wrapRootFn;
      let onBeforeRenderFn;
      let onDisposeFn;
      plugin.setup({
        modifyRoutes() {},
        wrapRoot(fn) { wrapRootFn = fn; },
        onBeforeRender(fn) { onBeforeRenderFn = fn; },
        onDispose(fn) { onDisposeFn = fn; },
      });
      await onBeforeRenderFn({
        ssrContext: {
          request: { raw: new Request('https://host.example/shop/1') },
        },
      });
      function CjsConsumer() {
        const service = cjsDiscovery.useDiscovery();
        return React.createElement(
          'p',
          null,
          service.getRoutesForMount('root').map(item => item.route).join(','),
        );
      }
      const Wrapped = wrapRootFn(CjsConsumer);
      const html = renderToStaticMarkup(React.createElement(Wrapped));
      assert.equal(html, '<p>/shop/*</p>');
      onDisposeFn?.();`,
    ],
    { cwd },
  );
});

it('loads the public update APIs in native Node ESM and CommonJS without UI rendering modules', async () => {
  const cwd = path.resolve(__dirname, '../host');
  for (const mode of ['module', 'commonjs']) {
    const load =
      mode === 'module'
        ? "import { shouldUpdateRemote, updateRemotes } from '@modern-js/runtime/mf/update'"
        : "const { shouldUpdateRemote, updateRemotes } = require('@modern-js/runtime/mf/update')";
    await promisify(execFile)(
      process.execPath,
      [
        '--input-type',
        mode,
        '--eval',
        `${load};
        const assert = ${mode === 'module' ? "(await import('node:assert/strict')).default" : "require('node:assert/strict')"};
        assert.equal(typeof shouldUpdateRemote, 'function');
        assert.equal(typeof updateRemotes, 'function');
        Promise.all([
          assert.rejects(shouldUpdateRemote({ name: 'weather', entry: 'https://example.invalid/mf-manifest.json' }), /No Modern SSR update manager/),
          assert.rejects(updateRemotes([]), /No Modern SSR update manager/),
        ]).catch(error => { console.error(error); process.exitCode = 1; });
      `,
      ],
      { cwd },
    );
  }
});

it('renders a registry scope through built Node callbacks and the existing router context', async () => {
  const packageRoot = path.resolve(
    __dirname,
    '../../../../packages/runtime/plugin-runtime',
  );
  const { rspack } = createRequire(path.join(packageRoot, 'package.json'))(
    '@rsbuild/core',
  );
  const manifest = JSON.parse(
    await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'),
  );
  const importTarget = (entry: { import?: string; default: string }) =>
    entry.import || entry.default;
  const scope = importTarget(manifest.exports['./internal/route-scope/server']);
  const mf = importTarget(manifest.exports['./mf/provider/server']);
  const plugin = manifest.exports['./plugin'].default;
  const router = manifest.exports['./router'].default;
  // The router build alias already selects the Node implementation in this
  // directory. New Node-only entries must retain its React Context identities.
  const nodeRouter = './dist/esm/router/runtime/plugin.node.mjs';
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'modern-bridge-exports-'),
  );
  const input = path.join(temporary, 'registry.js');
  const output = path.join(temporary, 'compiled.cjs');
  const from = (target: string) =>
    JSON.stringify(path.join(packageRoot, target));
  try {
    await fs.writeFile(
      input,
      `
import React from 'react';
import { createRuntime } from ${from(plugin)};
import { createScopedRoot } from ${from(scope)};
import { createBridgeComponent, render, hydrate, renderStream } from ${from(mf)};
import { routerPlugin } from ${from(nodeRouter)};
import { useLoaderData } from ${from(router)};
const Root = createScopedRoot({
  entryName: 'catalog', selected: true, basename: '/', serverLoaders: true,
  getDataBase: () => { throw new Error('SSR must run the local loader'); },
  routes: [{ id: 'detail', type: 'nested', isRoot: true, path: 'detail/:id',
    component: function Page({ label }) {
      const data = useLoaderData();
      return React.createElement('p', null, label + ':' + data.id);
    },
    loader: ({ params }) => ({ id: params.id }),
  }],
  createRuntime: (context, plugins) => createRuntime([routerPlugin()], undefined, context, plugins),
});
export async function run() {
  const provider = createBridgeComponent({ rootComponent: Root, render, hydrate, renderStream })();
  const result = await provider.renderStream({
    instanceId: 'built-inventory',
    url: 'http://host/inventory/detail/42', basename: '/inventory',
    identifierPrefix: 'built-', props: { label: 'Built' },
    signal: new AbortController().signal,
  });
  let html = '';
  let snapshot;
  if ('protocol' in result) {
    const reader = result.messages.getReader();
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value.type === 'html') html += value.html;
      if (value.type === 'data' || value.type === 'ready') snapshot = value.snapshot;
    }
  } else {
    html = await new Response(result.stream).text();
    snapshot = await result.snapshot;
  }
  return { html, snapshot };
}
`,
    );
    const compiler = rspack({
      mode: 'development',
      target: 'node',
      context: packageRoot,
      entry: input,
      devtool: false,
      resolve: {
        // Match Modern's Node extension selection, including its existing
        // async storage and server loader implementation.
        extensionAlias: { '.mjs': ['.node.mjs', '.server.mjs', '.mjs'] },
        // Keep each dependency's own resolution first. The temporary entry
        // only needs the runtime package's dependencies as a fallback.
        modules: ['node_modules', path.join(packageRoot, 'node_modules')],
      },
      output: {
        path: temporary,
        filename: 'compiled.cjs',
        library: { type: 'commonjs2' },
      },
      optimization: { minimize: false },
    });
    await new Promise<void>((resolve, reject) => {
      compiler.run((error, stats) => {
        compiler.close(closeError => {
          if (error || closeError) reject(error || closeError);
          else if (stats?.hasErrors())
            reject(new Error(stats.toString({ all: false, errors: true })));
          else resolve();
        });
      });
    });
    const require = createRequire(input);
    const result = await require(output).run();
    expect(result.html).toContain('<p>Built:42</p>');
    expect(result.snapshot).toMatchObject({
      basename: '/inventory',
      routerData: { loaderData: { detail: { id: '42' } } },
    });
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
});
