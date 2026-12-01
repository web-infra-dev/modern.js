import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import getPort from 'get-port';
import treeKill from 'tree-kill';
import { createResponseGate } from './response-gate.mjs';
import { createLabDeploymentPlatform } from './deployment-platform.mjs';
const fixtureRoot = fileURLToPath(new URL('../', import.meta.url));
const regularNames = [
  'host',
  'provider',
  'nested',
  'library',
  'providerV2',
  'libraryV2',
  'api',
  'hostInternal',
  'consumer',
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function startLab(
  mode = 'dev',
  fixedPorts = false,
  root = fixtureRoot,
  hostBase = '',
  serviceOnly = false,
  options = {},
) {
  const {
    updates,
    portAttempt = 0,
    serviceDeployment = false,
    serviceNested = process.env.MF_LAB_SERVICE_NESTED === '1',
    ssrScope = process.env.MF_LAB_SSR_SCOPE || 'application',
    ports: overridePorts,
    env: extraEnv,
    hostOnly = false,
  } = options;
  if (updates && !['ordinary', 'bridge', 'service', 'all'].includes(updates))
    throw new Error(`Unknown update scenario: ${updates}`);
  if (updates === 'all' && mode !== 'dev')
    throw new Error('The combined update lab is development-only');
  if (updates && serviceOnly)
    throw new Error('Update scenarios use the Weather Lab host');
  const updateOnly = updates === 'bridge' || updates === 'service';
  const configuredPorts =
    overridePorts ??
    (process.env.MF_LAB_PORTS
      ? JSON.parse(process.env.MF_LAB_PORTS)
      : undefined);
  if (
    configuredPorts !== undefined &&
    (!configuredPorts ||
      typeof configuredPorts !== 'object' ||
      Array.isArray(configuredPorts))
  ) {
    throw new Error('MF_LAB_PORTS must be a JSON object of service ports');
  }
  const includeConsumer =
    !serviceOnly &&
    !updateOnly &&
    !hostOnly &&
    existsSync(path.join(root, 'consumer/modern.config.ts')) &&
    (!configuredPorts || Number.isSafeInteger(configuredPorts.consumer));
  const effectiveRegularNames = includeConsumer
    ? regularNames
    : regularNames.filter(name => name !== 'consumer');
  const names = updateOnly
    ? [
        'host',
        'hostInternal',
        'provider',
        'api',
        ...(mode === 'production' ? ['providerV2'] : []),
      ]
    : serviceOnly
      ? ['provider', 'api', 'serviceSSR', 'serviceCSR']
      : effectiveRegularNames;
  const hostRequire = createRequire(path.join(root, 'host/package.json'));
  const modern = path.resolve(
    path.dirname(hostRequire.resolve('@modern-js/app-tools')),
    '../../bin/modern.js',
  );
  /** @type {Record<string, number>} */
  const ports = {};
  const portRangeStart = 12000 + Math.floor(Math.random() * 8000);
  for (const [index, name] of names.entries()) {
    if (configuredPorts) {
      const port = configuredPorts[name];
      if (
        !Number.isSafeInteger(port) ||
        port < 1 ||
        port > 65535 ||
        Object.values(ports).includes(port)
      ) {
        throw new Error(
          `MF_LAB_PORTS requires a distinct valid port for ${name}`,
        );
      }
      ports[name] = port;
      continue;
    }
    ports[name] = fixedPorts
      ? 4300 + index
      : await getPort({
          // Ephemeral client connections can claim port-0 allocations before
          // the later dev servers bind. Keep fixture listeners below that range.
          port: getPort.makeRange(portRangeStart, 25000),
          exclude: Object.values(ports),
        });
  }
  const weatherDelay = Number(
    process.env.MF_LAB_WEATHER_DELAY ??
      (serviceOnly ? process.env.MF_SERVICE_WEATHER_DELAY : undefined) ??
      900,
  );
  if (
    !Number.isSafeInteger(weatherDelay) ||
    weatherDelay < 0 ||
    weatherDelay > 5000
  )
    throw Error('Weather delay must be an integer between 0 and 5000 ms.');
  const processes = [];
  const processInfo = [];
  const servers = [];
  const tempDirs = [];
  const failures = [];
  let stopping = false;
  const logs = new Map();
  const configuredLogLimit = Number(process.env.MF_LAB_LOG_LIMIT);
  const logLimit =
    Number.isSafeInteger(configuredLogLimit) && configuredLogLimit > 0
      ? configuredLogLimit
      : process.env.DEBUG ||
          process.env.FEDERATION_DEBUG ||
          process.env.MF_LAB_DIAGNOSTICS
        ? 200000
        : 24000;
  /** @type {{ probe: string; path: string; completed: boolean; aborted: boolean }[]} */
  const routeRequests = [];
  /** @type {{ probe: string; completed: boolean; aborted: boolean; marker?: string }[]} */
  const bridgeRequests = [];
  /** @type {string[]} */
  const weatherRequests = [];
  const bridgeGates = new Map();
  const pendingOutlooks = new Map();
  const releasedBridgeGates = new Set();
  const documentGates = new Map();
  const responseGates = new Set();
  const bridgeResults = new Map();
  // These controls belong to one exact document/request sequence, and are
  // registered by tests only. Public routes and cancellation are unchanged.
  const gateDocument = pathname => {
    const gate = createResponseGate();
    documentGates.set(pathname, gate);
    responseGates.add(gate);
    return gate;
  };
  const queueBridgeResults = (probe, markers) => {
    bridgeResults.set(probe, [...markers]);
    return () => bridgeResults.delete(probe);
  };
  const releaseBridge = probe => {
    releasedBridgeGates.add(probe);
    bridgeGates.get(probe)?.();
    bridgeGates.delete(probe);
  };
  const env = {
    ...process.env,
    ...extraEnv,
    // Rstest can use a different Rspack version from the application under test.
    ...(process.env.MF_LAB_APP_NATIVE_BINDING
      ? {
          NAPI_RS_NATIVE_LIBRARY_PATH: process.env.MF_LAB_APP_NATIVE_BINDING,
        }
      : {}),
    MF_LAB_PORTS: JSON.stringify(ports),
    MF_LAB_SOURCE_ROOT: process.env.MF_LAB_SOURCE_ROOT || fixtureRoot,
    MF_LAB_SERVICE:
      serviceOnly || updates === 'service' || updates === 'all' || serviceNested
        ? '1'
        : '',
    MF_LAB_SERVICE_NESTED: serviceNested ? '1' : '',
    MF_LAB_UPDATES: updates || '',
    MF_LAB_SSR_SCOPE: ssrScope,
    MF_LAB_UPDATE_PLUGIN: path.join(fixtureRoot, 'scripts/update-lab.mjs'),
    MF_LAB_SERVICE_DEPLOYMENT: serviceDeployment ? '1' : '',
    MF_LAB_MODE: mode,
    MODERN_MF_AUTO_CORS: '1',
    NO_COLOR: '1',
    MODERN_SERVER_LOG_LEVEL: 'warn',
  };
  function launch(name, args, version = 'v1', continuous = false, cwdOverride) {
    const cwd = cwdOverride || path.join(root, name);
    const key = `${name}-${version}`;
    const child = spawn(
      process.execPath,
      updates && continuous ? ['--expose-gc', ...args] : args,
      {
        cwd,
        env: {
          ...env,
          MF_LAB_VERSION: version,
          ...(updates && mode === 'production'
            ? { MF_BUILD_VERSION: version }
            : {}),
          MF_LAB_HOST_MODE: name === 'service-csr' ? 'csr' : 'ssr',
          NODE_ENV:
            args.includes('build') || mode === 'production'
              ? 'production'
              : 'development',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    processes.push(child);
    processInfo.push({ name, key, pid: child.pid });
    logs.set(key, '');
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', chunk => {
        logs.set(key, (logs.get(key) + chunk).slice(-logLimit));
        if (process.env.MF_LAB_VERBOSE)
          process.stdout.write(`[${key}] ${chunk}`);
      });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code, signal) => {
        if (continuous && !stopping) {
          const failure = `${key} exited (code: ${code}, signal: ${signal})\n${logs.get(key)}`;
          failures.push(failure);
          console.error(failure);
        }
        if (!continuous)
          code === 0
            ? resolve()
            : reject(new Error(`${key} failed (${code})\n${logs.get(key)}`));
      });
      if (continuous) resolve(child);
    });
  }
  async function wait(url, json = false) {
    const deadline = Date.now() + 180000;
    let lastResponse;
    while (Date.now() < deadline) {
      if (failures.length) throw new Error(failures.join('\n'));
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(4000),
        });
        const body = await response.text();
        lastResponse = {
          status: response.status,
          type: response.headers.get('content-type'),
          body: body.slice(0, 300),
        };
        if (response.ok) {
          if (json) JSON.parse(body);
          return;
        }
      } catch (error) {
        lastResponse = { ...lastResponse, error: String(error) };
      }
      await sleep(200);
    }
    throw new Error(
      `Readiness timed out: ${url}\nLast response: ${JSON.stringify(lastResponse)}\n${[...logs].map(([key, log]) => `${key}:\n${log}`).join('\n')}`,
    );
  }
  async function verifyServicePort(name, expected, always = false) {
    if (!serviceOnly && !always) return;
    const key = `${name}-v1`;
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      if (failures.length) throw new Error(failures.join('\n'));
      const advertised = logs
        .get(key)
        ?.match(/Local:\s+https?:\/\/localhost:(\d+)\//);
      if (advertised) {
        if (Number(advertised[1]) !== expected)
          throw new Error(
            `SERVICE_PORT_CHANGED: ${name} requested ${expected}, listening ${advertised[1]}`,
          );
        return;
      }
      await sleep(100);
    }
    throw new Error(`Service listener was not advertised: ${key}`);
  }
  async function serveArtifacts(name, output, port) {
    const dir = path.join(root, name, output);
    const server = createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      try {
        const filename = path.resolve(
          dir,
          `.${decodeURIComponent(new URL(req.url, 'http://localhost').pathname)}`,
        );
        if (
          !filename.startsWith(`${dir}${path.sep}`) ||
          !(await stat(filename)).isFile()
        ) {
          res.writeHead(404).end();
          return;
        }
        res.setHeader(
          'Content-Type',
          filename.endsWith('.json')
            ? 'application/json'
            : filename.endsWith('.css')
              ? 'text/css'
              : filename.endsWith('.svg')
                ? 'image/svg+xml'
                : 'text/javascript',
        );
        createReadStream(filename).pipe(res);
      } catch {
        res.writeHead(404).end();
      }
    });
    servers.push(server);
    await new Promise(resolve => server.listen(port, resolve));
  }
  async function prepareConsumerDir() {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'modern-mf-consumer-'));
    tempDirs.push(tempRoot);
    await cp(path.join(root, 'ports.ts'), path.join(tempRoot, 'ports.ts'));
    const consumerDir = path.join(tempRoot, 'consumer');
    await cp(path.join(root, 'consumer'), consumerDir, {
      recursive: true,
      filter: filename =>
        !['node_modules', 'dist', '.modern-js', '.rsbuild'].includes(
          path.basename(filename),
        ),
    });
    const providerPkg = JSON.parse(
      await readFile(path.join(root, 'provider/package.json'), 'utf8'),
    );
    providerPkg.name = 'mf-lab-consumer';
    await writeFile(
      path.join(consumerDir, 'package.json'),
      JSON.stringify(providerPkg, null, 2),
    );
    const nodeModulesTarget = path.join(consumerDir, 'node_modules');
    await mkdir(nodeModulesTarget, { recursive: true });
    const providerNodeModules = path.join(root, 'provider/node_modules');
    for (const entry of await readdir(providerNodeModules)) {
      if (entry.startsWith('.') && !['.bin', '.pnpm'].includes(entry)) continue;
      const original = path.join(providerNodeModules, entry);
      const isDir = (await stat(original)).isDirectory();
      await symlink(
        original,
        path.join(nodeModulesTarget, entry),
        isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file',
      );
    }
    const rootTypes = path.resolve(fixtureRoot, '../../../node_modules/@types');
    if (
      existsSync(rootTypes) &&
      !existsSync(path.join(nodeModulesTarget, '@types'))
    ) {
      await symlink(
        rootTypes,
        path.join(nodeModulesTarget, '@types'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
    return consumerDir;
  }
  async function stop() {
    stopping = true;
    for (const gate of responseGates) gate.dispose();
    responseGates.clear();
    documentGates.clear();
    bridgeResults.clear();
    await Promise.all(
      servers.map(
        server =>
          new Promise(resolve => {
            server.closeAllConnections();
            server.close(resolve);
          }),
      ),
    );
    await Promise.all(
      processes
        .filter(child => child.exitCode === null && child.signalCode === null)
        .map(
          child =>
            new Promise(resolve => {
              const exited = new Promise(done => {
                if (child.exitCode !== null || child.signalCode !== null)
                  done();
                else child.once('exit', () => done());
              });
              treeKill(child.pid, 'SIGTERM', () => {
                const timer = setTimeout(() => {
                  if (child.exitCode === null && child.signalCode === null)
                    treeKill(child.pid, 'SIGKILL', () => resolve());
                  else resolve();
                }, 5000);
                exited.then(() => {
                  clearTimeout(timer);
                  resolve();
                });
              });
            }),
        ),
    );
    await Promise.allSettled(
      tempDirs.map(dir =>
        rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }),
      ),
    );
  }
  try {
    const gateway = createServer(async (req, res) => {
      if (req.url.startsWith('/_lab/offline/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Cache-Control', 'no-store');
        res
          .writeHead(503, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: 'LAB_REMOTE_OFFLINE' }));
        return;
      }
      const referer = req.headers.referer;
      if (
        referer &&
        /\/static\/js\/index(?:\.[\w]+)?\.js$/.test(
          new URL(req.url, 'http://localhost').pathname,
        )
      ) {
        const frame = new URL(referer);
        if (frame.pathname === '/weather') {
          const delay = Math.min(
            3000,
            Math.max(0, Number(frame.searchParams.get('delay')) || 0),
          );
          await sleep(delay);
          res.setHeader('x-lab-script-delay', String(delay));
        }
      }
      if (res.destroyed) return;
      const upstream = request(
        {
          hostname: 'localhost',
          port: ports.hostInternal,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            ...(updates &&
            ['wait', 'csr', 'reject'].includes(
              new URL(req.url, 'http://localhost').searchParams.get(
                '__labPolicy',
              ),
            )
              ? {
                  'x-lab-update-policy': new URL(
                    req.url,
                    'http://localhost',
                  ).searchParams.get('__labPolicy'),
                }
              : {}),
          },
        },
        response => {
          res.writeHead(response.statusCode, {
            ...response.headers,
            ...(/\/static\/js\/index(?:\.[\w]+)?\.js$/.test(
              new URL(req.url, 'http://localhost').pathname,
            )
              ? { 'cache-control': 'no-store' }
              : {}),
          });
          const gate = documentGates.get(req.url);
          if (gate) {
            documentGates.delete(req.url);
            gate.pipe(response, res);
          } else response.pipe(res);
        },
      );
      upstream.on('error', error => {
        if (!res.destroyed)
          console.error(`MF gateway failed: ${req.url}`, error);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    if (!serviceOnly) {
      servers.push(gateway);
      await new Promise(resolve => gateway.listen(ports.host, resolve));
    }
    let requestId = 0;
    let serviceDeploymentVersion = 'v1';
    let serviceDiscovery;
    const serviceManifests = new Map();
    const deploymentManifest = async version => {
      if (!serviceManifests.has(version)) {
        const port = version === 'v2' ? ports.providerV2 : ports.provider;
        serviceManifests.set(
          version,
          await (
            await fetch(`http://localhost:${port}/static/mf-manifest.json`)
          ).json(),
        );
      }
      return serviceManifests.get(version);
    };
    const deploymentPlatform = !serviceOnly
      ? createLabDeploymentPlatform({ root, ports })
      : null;
    const api = createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      const url = new URL(req.url, 'http://localhost');
      if (deploymentPlatform && url.pathname.startsWith('/_lab/deployments/')) {
        if (await deploymentPlatform.handleRequest(req, res, url)) return;
      }
      if (
        serviceDeployment &&
        url.pathname === '/service-deployment/select' &&
        req.method === 'POST'
      ) {
        const version = url.searchParams.get('version');
        if (!['v1', 'v2'].includes(version)) {
          res.writeHead(400).end();
          return;
        }
        serviceDeploymentVersion = version;
        res.writeHead(204).end();
        return;
      }
      if (
        serviceDeployment &&
        url.pathname === '/service-deployment/mf-manifest.json'
      ) {
        if (!serviceDiscovery) {
          serviceDiscovery = structuredClone(await deploymentManifest('v1'));
          serviceDiscovery.metaData.serviceBaseUrl = `http://localhost:${ports.api}/`;
          for (const expose of serviceDiscovery.exposes)
            if (typeof expose.servicePath === 'string')
              expose.servicePath = `service-deployment/render/${encodeURIComponent(expose.name)}`;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(serviceDiscovery));
        return;
      }
      if (
        serviceDeployment &&
        url.pathname.startsWith('/service-deployment/render/')
      ) {
        const current = await deploymentManifest(serviceDeploymentVersion);
        const expose = current.exposes.find(
          expose =>
            expose.name ===
            decodeURIComponent(
              url.pathname.slice('/service-deployment/render/'.length),
            ),
        );
        if (!expose?.servicePath) {
          res.writeHead(404).end();
          return;
        }
        const target = new URL(
          expose.servicePath,
          current.metaData.serviceBaseUrl,
        );
        const upstream = request(
          target,
          {
            method: req.method,
            headers: {
              ...req.headers,
              host: target.host,
              'content-type': req.headers['content-type'] || 'application/json',
              accept: 'application/x-ndjson',
            },
          },
          response => {
            res.writeHead(response.statusCode || 500, response.headers);
            response.pipe(res);
          },
        );
        upstream.on('error', error => res.destroy(error));
        req.once('aborted', () => upstream.destroy());
        res.once('close', () => upstream.destroy());
        req.pipe(upstream);
        return;
      }
      if (serviceOnly && url.pathname === '/service-stats') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({ weather: requestId, details: bridgeRequests }),
        );
        return;
      }
      if (url.pathname === '/bridge-data/cancel' && req.method === 'POST') {
        pendingOutlooks.get(url.searchParams.get('token'))?.();
        res.writeHead(204).end();
        return;
      }
      if (url.pathname === '/bridge-weather') {
        const kind = url.searchParams.get('kind') || '';
        const bulletins = {
          current: { temperature: 24, condition: 'Mostly sunny' },
          forecast: {
            days: [
              {
                day: 'Today',
                condition: 'Mostly sunny',
                high: 26,
                low: 18,
                rain: '10%',
              },
              {
                day: 'Tue',
                condition: 'Cloudy',
                high: 24,
                low: 17,
                rain: '20%',
              },
              {
                day: 'Wed',
                condition: 'Light rain',
                high: 21,
                low: 16,
                rain: '80%',
              },
              {
                day: 'Thu',
                condition: 'Sunny spells',
                high: 23,
                low: 16,
                rain: '15%',
              },
              {
                day: 'Fri',
                condition: 'Clear skies',
                high: 25,
                low: 18,
                rain: '5%',
              },
            ],
          },
          air: { aqi: 32 },
        };
        if (!Object.hasOwn(bulletins, kind)) {
          res.writeHead(404).end();
          return;
        }
        weatherRequests.push(kind);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...bulletins[kind], updatedAt: '10:30 CST' }));
        return;
      }
      if (url.pathname === '/bridge-data') {
        const probe = url.searchParams.get('probe') || '';
        const markers = bridgeResults.get(probe);
        const marker = markers?.shift();
        if (markers && !markers.length) bridgeResults.delete(probe);
        const cancelToken = url.searchParams.get('cancelToken');
        if (cancelToken) pendingOutlooks.set(cancelToken, () => res.destroy());
        const record = {
          probe,
          completed: false,
          aborted: false,
          ...(marker ? { marker } : {}),
        };
        bridgeRequests.push(record);
        res.on('close', () => {
          if (cancelToken) pendingOutlooks.delete(cancelToken);
          if (!res.writableFinished) record.aborted = true;
          bridgeGates.get(probe)?.();
          bridgeGates.delete(probe);
        });
        if (url.searchParams.has('hold') && !releasedBridgeGates.has(probe)) {
          await new Promise(resolve => bridgeGates.set(probe, resolve));
        }
        const delay = Math.min(
          5000,
          Math.max(0, Number(url.searchParams.get('delay')) || 0),
        );
        if (delay)
          await new Promise(resolve => {
            const timer = setTimeout(resolve, delay);
            res.once('close', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        if (res.destroyed) return;
        record.completed = true;
        if (url.searchParams.get('failure') === 'data') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Detailed outlook unavailable' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            detail: `Resolved ${marker || probe}`,
            ...(url.searchParams.has('day')
              ? {
                  outlook: ['wed', 'fri'].includes(url.searchParams.get('day'))
                    ? 'Bring an umbrella for showers. Plan a short walk between rain spells.'
                    : 'A good day for a lakeside walk. Bring sun protection and a light layer for the evening.',
                }
              : {}),
          }),
        );
        return;
      }
      if (url.pathname === '/route-loader') {
        const record = {
          probe: url.searchParams.get('probe') || '',
          path: url.searchParams.get('path') || '',
          completed: false,
          aborted: false,
        };
        routeRequests.push(record);
        res.on('close', () => {
          if (!res.writableFinished) record.aborted = true;
        });
        await sleep(250);
        if (res.destroyed) return;
        record.completed = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ path: record.path }));
        return;
      }
      if (url.pathname !== '/weather') {
        res.writeHead(404).end();
        return;
      }
      if (url.searchParams.get('failure') === 'data') {
        res
          .writeHead(503, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: 'Weather service unavailable' }));
        return;
      }
      if (url.searchParams.get('failure') === 'invalid') {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ temperature: null }));
        return;
      }
      const id = ++requestId;
      if (weatherDelay) await sleep(weatherDelay);
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          temperature: 30,
          condition: 'Partly cloudy',
          source: 'Local weather API',
          requestId: id,
        }),
      );
    });
    if (!hostOnly) {
      servers.push(api);
      await new Promise((resolve, reject) => {
        api.once('error', reject);
        api.listen(ports.api, resolve);
      });
    }
    for (const version of hostOnly || serviceOnly || updateOnly
      ? []
      : ['v1', 'v2']) {
      const libraryRequire = createRequire(
        path.join(root, 'library/package.json'),
      );
      const rslib = path.join(
        path.dirname(libraryRequire.resolve('@rslib/core/package.json')),
        'bin/rslib.js',
      );
      if (mode === 'dev' && version === 'v1') {
        await launch('library', [rslib, 'mf-dev'], version, true);
        await verifyServicePort('library', ports.library, true);
        await wait(`http://localhost:${ports.library}/mf-manifest.json`, true);
      } else {
        // Secondary releases stay immutable for explicit version-switch tests.
        await launch('library', [rslib, 'build'], version);
        await serveArtifacts(
          'library',
          version === 'v2' ? 'dist/v2' : 'dist/v1',
          version === 'v2' ? ports.libraryV2 : ports.library,
        );
      }
    }
    if (
      !hostOnly &&
      !serviceOnly &&
      !updateOnly &&
      !(updates && mode === 'production')
    ) {
      await launch('provider', [modern, 'build'], 'v2');
      await serveArtifacts('provider', 'dist-v2', ports.providerV2);
    }
    for (const [name, version, key] of hostOnly
      ? [['host', 'v1', 'hostInternal']]
      : updateOnly
        ? [
            ['provider', 'v1', 'provider'],
            ...(mode === 'production'
              ? [['provider', 'v2', 'providerV2']]
              : []),
            ['host', 'v1', 'hostInternal'],
          ]
        : serviceOnly
          ? [['provider', 'v1', 'provider']]
          : [
              ['provider', 'v1', 'provider'],
              ['nested', 'v1', 'nested'],
              ...(updates && mode === 'production'
                ? [['provider', 'v2', 'providerV2']]
                : []),
              // Probe the Host listener directly before checking the public gateway.
              ['host', 'v1', 'hostInternal'],
            ]) {
      if (mode === 'production') await launch(name, [modern, 'build'], version);
      await launch(
        name,
        [modern, mode === 'production' ? 'serve' : 'dev'],
        version,
        true,
      );
      await verifyServicePort(name, ports[key]);
      await wait(
        `http://localhost:${ports[key]}/${name === 'host' ? (updates ? '_lab/update/state' : hostBase.replace(/^\//, '')) : 'static/mf-manifest.json'}`,
        name !== 'host',
      );
    }
    if (includeConsumer) {
      const consumerCwd = await prepareConsumerDir();
      if (mode === 'production') {
        await launch('consumer', [modern, 'build'], 'v1', false, consumerCwd);
      }
      await launch(
        'consumer',
        [modern, mode === 'production' ? 'serve' : 'dev'],
        'v1',
        true,
        consumerCwd,
      );
      await verifyServicePort('consumer', ports.consumer);
      await wait(`http://localhost:${ports.consumer}/`);
    }
    if (serviceOnly) {
      for (const [name, key] of [
        ['service-ssr', 'serviceSSR'],
        ['service-csr', 'serviceCSR'],
      ]) {
        if (mode === 'production') await launch(name, [modern, 'build']);
        await launch(
          name,
          [modern, mode === 'production' ? 'serve' : 'dev'],
          'v1',
          true,
        );
        await verifyServicePort(name, ports[key]);
        await wait(`http://localhost:${ports[key]}/service?late=1`);
      }
    }
    if (!serviceOnly)
      await wait(
        `http://localhost:${ports.host}${updates ? '/_lab/update/state' : `${hostBase}/`}`,
      );
    return {
      ports,
      processInfo,
      url: `http://localhost:${serviceOnly ? ports.serviceSSR : ports.host}`,
      stop,
      logs,
      routeRequests,
      bridgeRequests,
      weatherRequests,
      releaseBridge,
      gateDocument,
      queueBridgeResults,
    };
  } catch (error) {
    await stop();
    if (
      serviceOnly &&
      !configuredPorts &&
      portAttempt < 3 &&
      /EADDRINUSE|address already in use|SERVICE_PORT_CHANGED/i.test(
        String(error),
      )
    )
      return startLab(mode, false, root, hostBase, true, {
        ...options,
        portAttempt: portAttempt + 1,
      });
    throw error;
  }
}
