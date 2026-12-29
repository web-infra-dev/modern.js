import type { MiddlewareHandler } from '@modern-js/server-runtime';
import { MANIFEST_EXT, SEPARATOR } from '@module-federation/sdk';

export const DATA_FETCH_QUERY = 'x-mf-data-fetch';
export const MF_DATA_FETCH_STATUS = {
  AWAIT: 0,
  LOADED: 1,
  LOADING: 2,
  ERROR: 3,
} as const;

type LegacyRemoteInfo = {
  name: string;
  ssrPublicPath: string;
  ssrRemoteEntry: string;
  globalName?: string;
} | null;

type DataFetchFn = (params: Record<string, unknown>) => unknown;

function wrapSetTimeout(
  targetPromise: Promise<unknown>,
  delay = 20000,
  id: string,
) {
  if (targetPromise && typeof targetPromise.then === 'function') {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error(`Data fetch for ID ${id} timed out after 20 seconds`));
      }, delay);

      targetPromise
        .then(value => {
          clearTimeout(timeoutId);
          resolve(value);
        })
        .catch(err => {
          clearTimeout(timeoutId);
          reject(err);
        });
    });
  }
  return undefined;
}

function addProtocol(url: string) {
  return url.startsWith('//') ? `https:${url}` : url;
}

function getDecodeQuery(url: URL, name: string) {
  const res = url.searchParams.get(name);
  return res ? decodeURIComponent(res) : null;
}

async function resolveRegisteredFetchDataFn(
  dataFetchItem: unknown,
): Promise<DataFetchFn | undefined> {
  if (!Array.isArray(dataFetchItem)) {
    return undefined;
  }
  const loaderSlot = dataFetchItem[0];
  if (!Array.isArray(loaderSlot)) {
    return undefined;
  }
  if (loaderSlot[2] !== undefined) {
    const resolved = await loaderSlot[2];
    if (typeof resolved === 'function') {
      return resolved as DataFetchFn;
    }
  }
  if (typeof loaderSlot[0] === 'function') {
    const loaded = await loaderSlot[0]();
    if (typeof loaded === 'function') {
      return loaded as DataFetchFn;
    }
  }
  return undefined;
}

/** Legacy MF v2 component data-fetch server fallback middleware (self-contained). */
const dataFetchServerMiddleware: MiddlewareHandler = async (ctx, next) => {
  let url: URL;
  let dataFetchKey: string | null;
  let params: Record<string, unknown>;
  let remoteInfo: LegacyRemoteInfo;
  try {
    url = new URL(ctx.req.url);
    dataFetchKey = getDecodeQuery(url, DATA_FETCH_QUERY);
    params = JSON.parse(getDecodeQuery(url, 'params') || '{}');
    const remoteInfoQuery = getDecodeQuery(url, 'remoteInfo');
    remoteInfo = remoteInfoQuery ? JSON.parse(remoteInfoQuery) : null;
  } catch {
    return next();
  }

  if (!dataFetchKey) {
    return next();
  }

  try {
    const g = globalThis as Record<string, any>;
    const currentMap: Record<string, any> = (g.__MF_DATA_FETCH_MAP__ ||= {});
    const hostInstance = g.__FEDERATION__?.__INSTANCES__?.[0];

    if (remoteInfo) {
      try {
        const remoteEntry = `${addProtocol(remoteInfo.ssrPublicPath) + remoteInfo.ssrRemoteEntry}`;
        if (!hostInstance) {
          throw new Error('host instance not found!');
        }
        const remote = hostInstance.options.remotes.find(
          (item: any) => item.name === remoteInfo?.name,
        );
        if (!remote) {
          hostInstance.registerRemotes([
            {
              name: remoteInfo.name,
              entry: remoteEntry,
              entryGlobalName: remoteInfo.globalName,
            },
          ]);
        } else if (
          !('entry' in remote) ||
          !String(remote.entry).includes(MANIFEST_EXT)
        ) {
          const { hostGlobalSnapshot, remoteSnapshot } =
            hostInstance.snapshotHandler.getGlobalRemoteInfo(remoteInfo);
          if (!hostGlobalSnapshot || !remoteSnapshot) {
            if ('version' in remote) delete remote.version;
            remote.entry = remoteEntry;
            remote.entryGlobalName = remoteInfo.globalName;
          }
        }
      } catch (e) {
        ctx.status(500);
        return ctx.text(
          `failed to fetch ${remoteInfo.name} data, error:\n ${e}`,
        );
      }
    }

    const requestParams = {
      ...params,
      isDowngrade: !remoteInfo,
      _id: dataFetchKey,
    };

    const registeredFn = await resolveRegisteredFetchDataFn(
      currentMap[dataFetchKey],
    );
    if (registeredFn) {
      const requestPromise = Promise.resolve().then(() =>
        registeredFn(requestParams),
      );
      const res = await wrapSetTimeout(requestPromise, 20000, dataFetchKey);
      return ctx.json(res as any);
    }

    const remoteId = dataFetchKey.split(SEPARATOR)[0];
    if (!hostInstance) {
      throw new Error('host instance not found!');
    }
    const mod = await hostInstance.loadRemote(remoteId);
    if (!mod || typeof mod !== 'object' || typeof mod.fetchData !== 'function') {
      throw new Error(`fetchData not found in remote ${remoteId}`);
    }
    const requestPromise = Promise.resolve().then(() =>
      mod.fetchData(requestParams),
    );
    const data = await wrapSetTimeout(requestPromise, 20000, dataFetchKey);
    return ctx.json(data as any);
  } catch (e) {
    ctx.status(500);
    return ctx.text(
      `failed to fetch ${remoteInfo?.name ?? 'remote'} data, error:\n ${e}`,
    );
  }
};

export default dataFetchServerMiddleware;
