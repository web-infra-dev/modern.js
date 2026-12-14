import type {
  ModernBridgeServicePolicy,
  ServicePrefetchRouteConfig,
} from '../types';

export type BrowserSerializedServicePolicy = Pick<
  ModernBridgeServicePolicy,
  'timeoutMs' | 'direct' | 'credentials' | 'headers'
>;

export interface ServicePrefetchBootstrapConfig {
  ingressPath: string;
  ttlMs?: number;
  routerBasename?: string;
  remotes: Array<{ name: string; alias?: string }>;
  services: Record<string, BrowserSerializedServicePolicy>;
  routes: ServicePrefetchRouteConfig[];
}

export function serializeHtmlScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, ch => {
    switch (ch) {
      case '<':
        return '\\u003c';
      case '>':
        return '\\u003e';
      case '/':
        return '\\u002f';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      default:
        return ch;
    }
  });
}

/**
 * Self-contained browser `<head>` bootstrap function.
 * Must NOT reference outer module bindings so `runEarlyServicePrefetch.toString()`
 * executes standalone inside an inline `<script>` tag before Host JS bundles load.
 */
export function runEarlyServicePrefetch(
  win: Window & Record<string, any>,
  config: ServicePrefetchBootstrapConfig,
): void {
  if (!win || !win.location || typeof win.fetch !== 'function') return;
  try {
    if (new URLSearchParams(win.location.search).get('csr')) return;
  } catch {
    return;
  }

  const normalizeBase = (raw?: string): string => {
    if (!raw) return '/';
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '/') return '/';
    return `/${trimmed.replace(/^\/+|\/+$/g, '')}`;
  };

  const addBase = (pathname: string, base?: string): string => {
    const b = normalizeBase(base);
    const p = pathname.startsWith('/') ? pathname : `/${pathname}`;
    if (b === '/') return p;
    return p === '/' ? b : `${b}${p}`;
  };

  const normalizeExpose = (expose?: string): string => {
    if (!expose) return '.';
    const trimmed = expose.trim();
    if (!trimmed || trimmed === '.' || trimmed === './') return '.';
    return trimmed.replace(/^\.\//, '');
  };

  const matchRoutePattern = (
    rawPattern: string,
    fullPathname: string,
    routerBasename?: string,
  ): { matched: true; pathnameBase: string; score: number } | undefined => {
    const hostBase = normalizeBase(routerBasename);
    let localPath = fullPathname || '/';
    if (hostBase !== '/') {
      if (localPath !== hostBase && !localPath.startsWith(`${hostBase}/`)) {
        return undefined;
      }
      localPath = localPath.slice(hostBase.length) || '/';
    }

    const trimmed = rawPattern.trim();
    if (!trimmed || trimmed === '/') {
      return localPath === '/'
        ? { matched: true, pathnameBase: hostBase, score: 100 }
        : undefined;
    }
    if (trimmed === '*' || trimmed === '/*') {
      return { matched: true, pathnameBase: hostBase, score: 1 };
    }

    let pattern = trimmed.replace(/^\/+|\/+$/g, '');
    let hasSplat = false;
    if (pattern === '*') {
      return { matched: true, pathnameBase: hostBase, score: 1 };
    }
    if (pattern.endsWith('/*')) {
      hasSplat = true;
      pattern = pattern.slice(0, -2);
    } else if (pattern.endsWith('*') && pattern !== '*') {
      hasSplat = true;
      pattern = pattern.slice(0, -1).replace(/\/+$/, '');
    }

    const patternSegments = pattern ? pattern.split('/').filter(Boolean) : [];
    const pathSegments = localPath.split('/').filter(Boolean);

    if (!hasSplat && pathSegments.length !== patternSegments.length) {
      return undefined;
    }
    if (hasSplat && pathSegments.length < patternSegments.length) {
      return undefined;
    }

    const matchedSegments: string[] = [];
    let score = hasSplat ? 10 : 50;
    for (let i = 0; i < patternSegments.length; i++) {
      const expected = patternSegments[i];
      const actual = pathSegments[i];
      if (expected.startsWith(':')) {
        if (!actual) return undefined;
        score += 3;
      } else if (expected !== actual) {
        return undefined;
      } else {
        score += 10;
      }
      matchedSegments.push(actual);
    }

    const localMatchedBase = matchedSegments.length
      ? `/${matchedSegments.join('/')}`
      : '/';
    return {
      matched: true,
      pathnameBase: normalizeBase(addBase(localMatchedBase, hostBase)),
      score,
    };
  };

  const buildIdentifierPrefix = (instanceId: string): string => {
    let hex = '';
    for (let i = 0; i < instanceId.length; i++) {
      const code = instanceId.charCodeAt(i);
      hex +=
        (code & 255).toString(16).padStart(2, '0') +
        (code >> 8).toString(16).padStart(2, '0');
    }
    return `mf-client-${hex}-`;
  };

  const joinServiceEndpoint = (
    serviceBaseUrl: unknown,
    servicePath: unknown,
  ): string | undefined => {
    if (
      typeof serviceBaseUrl !== 'string' ||
      !serviceBaseUrl ||
      typeof servicePath !== 'string' ||
      !servicePath ||
      servicePath.trim() !== servicePath ||
      /^[\\/]/.test(servicePath) ||
      /[\\?#\u0000-\u0020]/.test(servicePath) ||
      /^[a-z][a-z\d+.-]*:/i.test(servicePath) ||
      servicePath.split('/').some(segment => /^(?:\.|%2e){1,2}$/i.test(segment))
    ) {
      return undefined;
    }
    try {
      const base = new URL(
        serviceBaseUrl.endsWith('/') ? serviceBaseUrl : `${serviceBaseUrl}/`,
      );
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        return undefined;
      }
      return new URL(servicePath, base).href;
    } catch {
      return undefined;
    }
  };

  const readDiscoveryData = (): Record<string, any> | undefined => {
    const globalData = win.__MODERN_DISCOVERY_DATA__;
    if (globalData && typeof globalData === 'object') return globalData;
    const el = win.document?.getElementById?.('__MODERN_DISCOVERY_DATA__');
    if (el?.textContent) {
      try {
        const parsed = JSON.parse(el.textContent);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  const findSnapshotEntry = (
    moduleInfo: Record<string, any> | undefined,
    remoteName: string,
    versionHint?: string,
  ): Record<string, any> | undefined => {
    if (!moduleInfo || typeof moduleInfo !== 'object') return undefined;
    let targetVersion = versionHint;
    if (!targetVersion) {
      for (const entry of Object.values(moduleInfo)) {
        const matched = entry?.remotesInfo?.[remoteName]?.matchedVersion;
        if (typeof matched === 'string' && matched) {
          targetVersion = matched;
          break;
        }
      }
    }
    if (targetVersion) {
      const exact = `${remoteName}:${targetVersion}`;
      if (moduleInfo[exact]) return moduleInfo[exact];
      for (const key of Object.keys(moduleInfo)) {
        if (key.endsWith(`:${remoteName}:${targetVersion}`)) {
          return moduleInfo[key];
        }
      }
      // Never guess an arbitrary unrelated version when an explicit version was requested.
      if (versionHint) return undefined;
    }
    if (moduleInfo[remoteName] && typeof moduleInfo[remoteName] === 'object') {
      return moduleInfo[remoteName];
    }
    const prefix = `${remoteName}:`;
    for (const key of Object.keys(moduleInfo)) {
      if (key.startsWith(prefix) && moduleInfo[key]) {
        return moduleInfo[key];
      }
    }
    return undefined;
  };

  const splitModuleRequest = (rawId: string) => {
    const matchedRemote = [...(config.remotes || [])]
      .sort(
        (a, b) =>
          Math.max(b.name.length, b.alias?.length || 0) -
          Math.max(a.name.length, a.alias?.length || 0),
      )
      .find(
        item =>
          rawId === item.name ||
          rawId.startsWith(`${item.name}/`) ||
          (item.alias &&
            (rawId === item.alias || rawId.startsWith(`${item.alias}/`))),
      );
    if (matchedRemote) {
      const prefix =
        rawId === matchedRemote.name ||
        rawId.startsWith(`${matchedRemote.name}/`)
          ? matchedRemote.name
          : matchedRemote.alias!;
      const rest = rawId.slice(prefix.length).replace(/^\/+/, '');
      const expose = rest ? `./${rest}` : '.';
      const aliasName = matchedRemote.alias || matchedRemote.name;
      return {
        canonicalName: matchedRemote.name,
        aliasName,
        expose,
        canonicalId: rest
          ? `${matchedRemote.name}/${rest}`
          : matchedRemote.name,
        aliasId: rest ? `${aliasName}/${rest}` : aliasName,
      };
    }

    let remoteName = rawId;
    let rest = '';
    if (rawId.startsWith('@')) {
      const parts = rawId.split('/');
      if (parts.length >= 2) {
        remoteName = `${parts[0]}/${parts[1]}`;
        rest = parts.slice(2).join('/');
      }
    } else {
      const slashIndex = rawId.indexOf('/');
      if (slashIndex !== -1) {
        remoteName = rawId.slice(0, slashIndex);
        rest = rawId.slice(slashIndex + 1);
      }
    }
    return {
      canonicalName: remoteName,
      aliasName: remoteName,
      expose: rest ? `./${rest}` : '.',
      canonicalId: rest ? `${remoteName}/${rest}` : remoteName,
      aliasId: rest ? `${remoteName}/${rest}` : remoteName,
    };
  };

  const resolvePolicy = (parts: {
    canonicalName: string;
    aliasName: string;
    canonicalId: string;
    aliasId: string;
  }): BrowserSerializedServicePolicy => {
    const table = config.services || {};
    const layers = [
      table['*'],
      table[parts.canonicalName],
      parts.aliasName !== parts.canonicalName
        ? table[parts.aliasName]
        : undefined,
      table[parts.canonicalId],
      parts.aliasId !== parts.canonicalId ? table[parts.aliasId] : undefined,
    ];
    let headers: Record<string, string> | undefined;
    let merged: BrowserSerializedServicePolicy = {};
    for (const layer of layers) {
      if (!layer) continue;
      merged = { ...merged, ...layer };
      if (layer.headers) {
        headers = { ...headers, ...layer.headers };
      }
    }
    if (headers) merged.headers = headers;
    return merged;
  };

  const tryPrefetch = (): boolean => {
    const discoveryData = readDiscoveryData();
    const moduleInfo: Record<string, any> | undefined =
      win.__FEDERATION__?.moduleInfo || discoveryData?.moduleInfo;

    type CandidateRoute = ServicePrefetchRouteConfig & {
      explicit: boolean;
      version?: string;
    };
    const candidates: CandidateRoute[] = [];

    for (const route of config.routes || []) {
      if (
        route &&
        typeof route.route === 'string' &&
        typeof route.module === 'string'
      ) {
        candidates.push({ ...route, explicit: true });
      }
    }
    if (Array.isArray(win.__MF_SERVICE_ROUTES__)) {
      for (const route of win.__MF_SERVICE_ROUTES__) {
        if (
          route &&
          typeof route.route === 'string' &&
          typeof route.module === 'string'
        ) {
          candidates.push({ ...route, explicit: true });
        }
      }
    }
    const rootContextRoutes = Array.isArray(discoveryData?.contexts)
      ? discoveryData.contexts.find((ctx: any) => ctx?.mountId === 'root')
          ?.routes
      : undefined;
    const discoveredRoutes =
      rootContextRoutes ||
      discoveryData?.mounts?.root?.routes ||
      discoveryData?.routes;
    if (Array.isArray(discoveredRoutes)) {
      for (const item of discoveredRoutes) {
        if (
          item &&
          typeof item.route === 'string' &&
          typeof item.moduleName === 'string' &&
          typeof item.expose === 'string'
        ) {
          const normExp = normalizeExpose(item.expose);
          const mod =
            normExp === '.' ? item.moduleName : `${item.moduleName}/${normExp}`;
          candidates.push({
            route: item.route,
            module: mod,
            inferBasename: true,
            props: item.props,
            explicit: false,
            version:
              typeof item.versionOrUrl === 'string'
                ? item.versionOrUrl
                : undefined,
          });
        }
      }
    }

    if (!candidates.length) {
      return Boolean(discoveryData || moduleInfo);
    }

    let needsDeferredSnapshot = false;
    const pathname = win.location.pathname || '/';
    const started: Record<string, true> = (win.__MF_BRIDGE_PREFETCH_KEYS__ ||=
      {});
    const ttlMs =
      typeof config.ttlMs === 'number' && config.ttlMs > 0
        ? config.ttlMs
        : 15000;
    const rawNonce = (
      win.document?.querySelector?.('script[nonce]') as HTMLElement | null
    )?.nonce;
    const nonce =
      typeof rawNonce === 'string' && rawNonce && rawNonce !== 'undefined'
        ? rawNonce
        : undefined;

    const matchedCandidates = candidates
      .map(candidate => {
        const matched = matchRoutePattern(
          candidate.route,
          pathname,
          config.routerBasename,
        );
        return matched ? { candidate, matched } : undefined;
      })
      .filter(
        (
          entry,
        ): entry is {
          candidate: CandidateRoute;
          matched: { matched: true; pathnameBase: string; score: number };
        } => Boolean(entry),
      )
      .sort((a, b) => {
        if (b.matched.score !== a.matched.score) {
          return b.matched.score - a.matched.score;
        }
        return Number(b.candidate.explicit) - Number(a.candidate.explicit);
      });

    // Keep only the top-scoring route candidates (preventing parent catch-all
    // routes from firing duplicate POSTs alongside a more specific child route).
    const topScore = matchedCandidates[0]?.matched.score;
    const selectedCandidates =
      topScore !== undefined
        ? matchedCandidates.filter(entry => entry.matched.score === topScore)
        : [];

    for (const { candidate, matched } of selectedCandidates) {
      const parts = splitModuleRequest(candidate.module);
      const policy = resolvePolicy(parts);
      const snapshot =
        findSnapshotEntry(moduleInfo, parts.canonicalName, candidate.version) ||
        (parts.aliasName !== parts.canonicalName
          ? findSnapshotEntry(moduleInfo, parts.aliasName, candidate.version)
          : undefined);

      const normExp = normalizeExpose(parts.expose);
      const exposeMeta = Array.isArray(snapshot?.modules)
        ? snapshot.modules.find(
            (m: any) =>
              normalizeExpose(m?.modulePath) === normExp ||
              normalizeExpose(m?.moduleName) === normExp,
          )
        : undefined;

      if (
        Array.isArray(snapshot?.modules) &&
        (!exposeMeta ||
          !Object.prototype.hasOwnProperty.call(exposeMeta, 'servicePath'))
      ) {
        // Snapshot explicitly proves this expose is NOT a Service App.
        continue;
      }

      let endpoint: string | undefined;
      if (policy.direct) {
        if (candidate.url) {
          try {
            endpoint = new URL(candidate.url, win.location.href).href;
          } catch {
            endpoint = undefined;
          }
        } else if (snapshot) {
          endpoint = joinServiceEndpoint(
            snapshot.serviceBaseUrl,
            exposeMeta?.servicePath,
          );
        } else {
          needsDeferredSnapshot = true;
          continue;
        }
      } else {
        if (
          !candidate.explicit &&
          (!exposeMeta ||
            !Object.prototype.hasOwnProperty.call(exposeMeta, 'servicePath'))
        ) {
          if (!snapshot) needsDeferredSnapshot = true;
          continue;
        }
        try {
          const ingressBase = config.ingressPath.endsWith('/')
            ? config.ingressPath
            : `${config.ingressPath}/`;
          const resolved = new URL(
            candidate.url ||
              `${ingressBase}${encodeURIComponent(parts.aliasId)}`,
            win.location.href,
          );
          if (resolved.origin !== win.location.origin) continue;
          endpoint = resolved.href;
        } catch {
          endpoint = undefined;
        }
      }

      if (!endpoint) continue;

      const basename =
        candidate.basename === false
          ? undefined
          : typeof candidate.basename === 'string'
            ? normalizeBase(candidate.basename)
            : candidate.inferBasename
              ? matched.pathnameBase
              : undefined;
      const props =
        candidate.props && typeof candidate.props === 'object'
          ? candidate.props
          : {};
      const dedupeKey = JSON.stringify([
        endpoint,
        parts.aliasId,
        `${win.location.origin}${win.location.pathname}${win.location.search}`,
        basename || '',
        props,
      ]);
      if (started[dedupeKey]) continue;
      started[dedupeKey] = true;

      const seq = (win.__MF_BRIDGE_PREFETCH_SEQ__ =
        (win.__MF_BRIDGE_PREFETCH_SEQ__ || 0) + 1);
      const renderId = `mf-early-${seq}`;
      const identifierPrefix = buildIdentifierPrefix(renderId);
      const controller = new AbortController();
      const response = win.fetch(endpoint, {
        method: 'POST',
        ...(policy.credentials !== undefined
          ? { credentials: policy.credentials }
          : {}),
        headers: {
          ...policy.headers,
          'content-type': 'application/json',
          accept: 'application/x-ndjson',
          'x-mf-bridge-buffer-bytes': '4194304',
        },
        redirect: 'manual',
        signal: controller.signal,
        body: JSON.stringify({
          protocol: 'module-federation/bridge-ssr/producer/v1',
          request: {
            instanceId: renderId,
            identifierPrefix,
            url: win.location.href,
            moduleName: parts.aliasId,
            ...(basename !== undefined ? { basename } : {}),
            ...(nonce ? { nonce } : {}),
            props,
          },
        }),
      });
      // Prevent unhandledrejection warnings if aborted or rejected before React loads.
      response.catch(() => {});

      const queue: any[] = (win.__MF_BRIDGE_PREFETCH__ ||= []);
      const record: any = {
        url: endpoint,
        moduleName: parts.aliasId,
        direct: Boolean(policy.direct),
        ...(policy.timeoutMs !== undefined
          ? { timeoutMs: policy.timeoutMs }
          : {}),
        ...(policy.credentials !== undefined
          ? { credentials: policy.credentials }
          : {}),
        ...(policy.headers !== undefined ? { headers: policy.headers } : {}),
        ttlMs,
        createdAt: Date.now(),
        renderId,
        identifierPrefix,
        request: {
          url: win.location.href,
          ...(basename !== undefined ? { basename } : {}),
          ...(nonce ? { nonce } : {}),
          props,
        },
        controller,
        response,
      };
      record.timer = setTimeout(() => {
        const idx = queue.indexOf(record);
        if (idx !== -1) queue.splice(idx, 1);
        controller.abort();
      }, ttlMs);
      queue.push(record);
    }

    return !needsDeferredSnapshot;
  };

  const completed = tryPrefetch();
  if (!completed && win.document?.readyState === 'loading') {
    const onReadyState = () => {
      if (win.document.readyState !== 'loading') {
        win.document.removeEventListener('readystatechange', onReadyState);
        tryPrefetch();
      }
    };
    win.document.addEventListener('readystatechange', onReadyState);
  }
}

export function createServicePrefetchBootstrapScript(
  config: ServicePrefetchBootstrapConfig,
): string {
  return `(${runEarlyServicePrefetch.toString()})(window,${serializeHtmlScriptJson(config)});`;
}
