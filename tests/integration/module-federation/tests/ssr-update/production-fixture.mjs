import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { buildApp } from './build.mjs';
import { packageRequire } from './packages.mjs';
import {
  appTools,
  react,
  reactDOM,
  prepareApp,
  linkDependencies,
} from './fixture-app.mjs';

export async function closeServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) =>
    server.close(error => (error ? reject(error) : resolve())),
  );
}

export async function startAssetServer({
  root,
  port,
  resolvePath = pathname => pathname,
  onFile,
}) {
  const releasesDir = path.join(root, 'releases');
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://asset.invalid').pathname;
      const requested = resolvePath(pathname, request);
      const file = path.resolve(releasesDir, `.${requested}`);
      if (!file.startsWith(releasesDir + path.sep))
        throw new Error('Invalid asset path');
      if (onFile) await onFile(requested, file);
      const data = await fs.readFile(file);
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader(
        'Content-Type',
        file.endsWith('.json') ? 'application/json' : 'application/javascript',
      );
      response.end(data);
    } catch {
      response.statusCode = 404;
      response.end('Missing asset');
    }
  });
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

export async function startHostProdServer({
  root,
  directory = 'host',
  port,
  plugins,
  ssrApplication,
}) {
  const { createProdServer } = packageRequire('@modern-js/prod-server');
  const distDir = path.join(root, directory, 'dist');
  const server = await createProdServer({
    pwd: distDir,
    serverConfigPath: path.join(root, 'missing-config'),
    config: {
      server: { ssr: true },
      output: {},
      source: {},
      tools: {},
      html: {},
      bff: {},
      dev: {},
      security: {},
    },
    appContext: { apiDirectory: '', lambdaDirectory: '' },
    routes: JSON.parse(
      await fs.readFile(path.join(distDir, 'route.json'), 'utf8'),
    ).routes,
    ...(plugins ? { plugins } : {}),
    ...(ssrApplication ? { ssrApplication } : {}),
  });
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    server,
    address,
    url: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

export async function buildProductionReleases({
  root,
  assetURL,
  formalAPI = false,
  asyncStartup,
}) {
  const dir = path.join(root, 'remote');
  await prepareApp(dir, 'r6-remote');
  const config = {
    name: 'r6_remote',
    filename: 'remoteEntry.js',
    dts: false,
    exposes: {
      './Counter': './src/Counter.tsx',
      ...(formalAPI ? { './Delayed': './src/Delayed.tsx' } : {}),
    },
    shared: {
      react: { singleton: true },
      'react-dom': { singleton: true },
    },
    ...(asyncStartup !== undefined ? { experiments: { asyncStartup } } : {}),
  };
  await fs.writeFile(
    path.join(dir, 'modern.config.ts'),
    `import {appTools,defineConfig} from '@modern-js/app-tools'; export default defineConfig({output:{disableTsChecker:true,assetPrefix:'${assetURL}/v1/'},source:{alias:{react:${JSON.stringify(react)}, 'react-dom':${JSON.stringify(reactDOM)}}},server:{ssr:{mode:'stream'}},plugins:[appTools()],moduleFederation:{ssr:{cacheUpdates:true},config:${JSON.stringify(config)}}});`,
  );
  await fs.writeFile(
    path.join(dir, 'src/routes/page.tsx'),
    'export default () => <p>provider</p>;',
  );
  await fs.writeFile(
    path.join(dir, 'src/Counter.tsx'),
    'import {useState,useEffect} from "react"; export const release="v1"; export default function Counter(){const [n,set]=useState(0); useEffect(()=>{document.getElementById("remote-counter").dataset.hydrated="true"},[]); return <button id="remote-counter" onClick={()=>set(n+1)}>v1:{n}</button>}',
  );
  if (formalAPI) {
    await fs.writeFile(
      path.join(dir, 'src/Delayed.tsx'),
      'export default () => <span>v1:delayed-remote</span>;',
    );
  }
  const v1 = await buildApp(
    process.execPath,
    [path.join(appTools, 'bin/modern.js'), 'build'],
    {
      cwd: dir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        MF_BUILD_VERSION: 'v1',
        TS_NODE_COMPILER: 'typescript-compiler',
      },
      stdio: 'inherit',
    },
  );
  if (v1.status !== 0)
    throw new Error(`Provider v1 build failed: ${v1.status ?? v1.signal}`);
  await fs.mkdir(path.join(root, 'releases'), { recursive: true });
  await fs.cp(path.join(dir, 'dist'), path.join(root, 'releases/v1'), {
    recursive: true,
  });

  for (const file of [
    'modern.config.ts',
    'src/Counter.tsx',
    ...(formalAPI ? ['src/Delayed.tsx'] : []),
  ]) {
    const text = await fs.readFile(path.join(dir, file), 'utf8');
    await fs.writeFile(path.join(dir, file), text.replaceAll('v1', 'v2'));
  }
  const v2 = await buildApp(
    process.execPath,
    [path.join(appTools, 'bin/modern.js'), 'build'],
    {
      cwd: dir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        MF_BUILD_VERSION: 'v2',
      },
      stdio: 'inherit',
    },
  );
  if (v2.status !== 0)
    throw new Error(`Provider v2 build failed: ${v2.status ?? v2.signal}`);
  await fs.cp(path.join(dir, 'dist'), path.join(root, 'releases/v2'), {
    recursive: true,
  });
}

export async function buildProductionHost({
  root,
  directory = 'host',
  name = 'r6_host',
  buildVersion = 'host-a',
  entry,
  formalAPI = false,
  asyncStartup,
}) {
  const dir = path.join(root, directory);
  await prepareApp(dir, name.replaceAll('_', '-'));
  const config = {
    name,
    dts: false,
    remotes: {
      remote: `r6_remote@${entry}`,
    },
    shared: {
      react: { singleton: true },
      'react-dom': { singleton: true },
    },
    ...(asyncStartup !== undefined ? { experiments: { asyncStartup } } : {}),
  };
  await fs.writeFile(
    path.join(dir, 'modern.config.ts'),
    `import {appTools,defineConfig} from '@modern-js/app-tools'; export default defineConfig({output:{disableTsChecker:true},source:{alias:{react:${JSON.stringify(react)}, 'react-dom':${JSON.stringify(reactDOM)}}},server:{ssr:{mode:'stream'}},plugins:[appTools()],moduleFederation:{ssr:{cacheUpdates:true},config:${JSON.stringify(config)}}});`,
  );
  await fs.writeFile(
    path.join(dir, 'src/routes/page.tsx'),
    `import Counter from 'remote/Counter'; import {Suspense,use} from 'react'; function Held(){if(typeof document==='undefined' && globalThis.__r6Stream){globalThis.__r6Stream.started();use(globalThis.__r6Stream.promise);} return <span>stream complete</span>;} export default () => <main><h1>SSR release</h1><Counter /><Suspense fallback={<span>stream pending</span>}><Held /></Suspense></main>;`,
  );
  await fs.writeFile(
    path.join(dir, 'src/routes/page.data.ts'),
    `${formalAPI ? `import {shouldUpdateRemote,updateRemotes} from '@modern-js/runtime/mf'; globalThis.__r6FormalMF = {shouldUpdateRemote,updateRemotes};` : ''} export const loader = async ({request}) => {await globalThis.__r6Loader?.(request);return {data:'loader-ready'}}; export const action=async({request})=>{globalThis.__r6Actions=(globalThis.__r6Actions||0)+1;return {action:await request.text()}};`,
  );
  await fs.mkdir(path.join(dir, 'src/routes/client'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'src/routes/client/page.tsx'),
    formalAPI
      ? `import Delayed from 'remote/Delayed'; export default () => <main><Delayed /></main>;`
      : `import Counter from 'remote/Counter'; export default () => <main><h1>Client-ready counter</h1><Counter /></main>;`,
  );
  const result = await buildApp(
    process.execPath,
    [path.join(appTools, 'bin/modern.js'), 'build'],
    {
      cwd: dir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        MF_BUILD_VERSION: buildVersion,
        TS_NODE_COMPILER: 'typescript-compiler',
      },
      stdio: 'inherit',
    },
  );
  if (result.status !== 0)
    throw new Error(`Host build failed: ${result.status ?? result.signal}`);
}

export async function buildProductionFixture({
  root,
  assetURL,
  manifestURL = undefined,
  formalAPI = false,
  identity = false,
  asyncStartup,
}) {
  await buildProductionReleases({
    root,
    assetURL,
    formalAPI,
    asyncStartup,
  });
  await buildProductionHost({
    root,
    directory: 'host',
    name: 'r6_host',
    buildVersion: 'host-a',
    entry: manifestURL || `${assetURL}/v1/mf-manifest.json`,
    formalAPI,
    asyncStartup,
  });
  if (identity) {
    const host = path.join(root, 'host');
    const secondHost = path.join(root, 'host-b');
    await fs.mkdir(secondHost, { recursive: true });
    await fs.cp(path.join(host, 'src'), path.join(secondHost, 'src'), {
      recursive: true,
    });
    for (const file of ['package.json', 'tsconfig.json'])
      await fs.copyFile(path.join(host, file), path.join(secondHost, file));
    await linkDependencies(secondHost);
    const config = await fs.readFile(
      path.join(host, 'modern.config.ts'),
      'utf8',
    );
    await fs.writeFile(
      path.join(secondHost, 'modern.config.ts'),
      config
        .replace('"name":"r6_host"', '"name":"r6_host_b"')
        .replaceAll(
          `${assetURL}/v1/mf-manifest.json`,
          `${assetURL}/v2/mf-manifest.json`,
        ),
    );
    const build = await buildApp(
      process.execPath,
      [path.join(appTools, 'bin/modern.js'), 'build'],
      {
        cwd: secondHost,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          MF_BUILD_VERSION: 'host-b',
        },
        stdio: 'inherit',
      },
    );
    if (build.status !== 0)
      throw new Error(
        `Second host build failed: ${build.status ?? build.signal}`,
      );
  }
}
