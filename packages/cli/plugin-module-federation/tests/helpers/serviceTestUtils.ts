import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import type { Manifest } from '@module-federation/sdk';

export const SERVICE_PROTOCOL =
  'module-federation/bridge-ssr/producer/v1' as const;

export function createServiceManifest(options: {
  name: string;
  buildVersion?: string;
  publicPath?: string;
  serviceBaseUrl: string;
  remoteEntryName?: string;
  remoteEntryType?: 'global' | 'commonjs-module';
  ssrRemoteEntry?: { name: string; path: string; type: 'commonjs-module' };
  ssrPublicPath?: string;
  exposes?: Manifest['exposes'];
}): Manifest {
  const {
    name,
    buildVersion = `${name}-v1`,
    publicPath = '/assets/',
    serviceBaseUrl,
    remoteEntryName = 'remoteEntry.js',
    remoteEntryType = 'global',
    ssrRemoteEntry,
    ssrPublicPath,
    exposes = [
      {
        id: `${name}:App`,
        name: 'App',
        path: './App',
        render: 'bridge',
        servicePath: '_modern/mf/service/App',
        assets: {
          js: { sync: [], async: [] },
          css: { sync: [], async: [] },
        },
      },
    ],
  } = options;
  return {
    id: name,
    name,
    metaData: {
      name,
      globalName: name,
      type: 'app',
      publicPath,
      ...(ssrPublicPath !== undefined ? { ssrPublicPath } : {}),
      serviceBaseUrl,
      buildInfo: { buildVersion, buildName: name },
      remoteEntry: {
        name: remoteEntryName,
        path: '',
        type: remoteEntryType,
      },
      ...(ssrRemoteEntry ? { ssrRemoteEntry } : {}),
    },
    exposes,
    shared: [],
    remotes: [],
  } as Manifest;
}

export function createServiceRequestBody(
  overrides: {
    instanceId?: string;
    identifierPrefix?: string;
    moduleName?: string;
    url?: string;
    basename?: string;
    props?: Record<string, unknown>;
    buildVersion?: string;
  } = {},
) {
  const {
    instanceId = 'inst-1',
    identifierPrefix = 'inst-p-',
    moduleName = 'weather/App',
    url = 'https://host.test/service',
    basename = '/',
    props = {},
    buildVersion,
  } = overrides;
  return {
    protocol: SERVICE_PROTOCOL,
    ...(buildVersion !== undefined ? { buildVersion } : {}),
    request: {
      instanceId,
      identifierPrefix,
      moduleName,
      url,
      basename,
      props,
    },
  };
}

export function createIngressContext(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const origin = new URL(url).origin;
  return {
    get: () => undefined,
    req: {
      raw: new Request(url, {
        method: 'POST',
        headers: {
          origin,
          'content-type': 'application/json',
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    },
  };
}

export async function readNdjsonFrames(response: Response): Promise<any[]> {
  return (await response.text())
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

export async function startTestHttpServer(
  servers: Server[],
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP port');
  }
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

export async function closeTestServers(servers: Server[]): Promise<void> {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
