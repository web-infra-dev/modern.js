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
    const cleaned = trimmed.replace(/^\.\//, '').replace(/^\/+/, '');
    return cleaned || '.';
  };

  const decodePath = (value: string): string => {
    try {
      return value
        .split('/')
        .map(v => decodeURIComponent(v).replace(/\//g, '%2F'))
        .join('/');
    } catch {
      return value;
    }
  };

  const explodeOptional = (pattern: string): string[] => {
    const segs = pattern.split('/');
    if (!segs.length) return [];
    const first = segs[0];
    const rest = segs.slice(1);
    const isOpt = first.endsWith('?');
    const req = isOpt ? first.slice(0, -1) : first;
    if (!rest.length) return isOpt ? [req, ''] : [req];
    const restExp = explodeOptional(rest.join('/'));
    const out = restExp.map(s => (s === '' ? req : `${req}/${s}`));
    if (isOpt) out.push(...restExp);
    return out;
  };

  const isUnsupportedPattern = (rawPattern: string): boolean => {
    const trimmed = rawPattern.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) return false;
    for (const variant of explodeOptional(trimmed)) {
      const clean = variant.replace(/^\/+|\/+$/g, '');
      const hasSplat = clean === '*' || clean.endsWith('/*');
      const core = clean === '*' ? '' : hasSplat ? clean.slice(0, -2) : clean;
      for (const seg of core ? core.split('/').filter(Boolean) : []) {
        if (
          seg.includes('*') ||
          (seg.includes(':') && !/^:[\w-]+$/.test(seg))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const matchRoutePattern = (
    rawPattern: string,
    fullPathname: string,
    routerBasename?: string,
  ): { matched: true; pathnameBase: string; score: number } | undefined => {
    const hostBase = normalizeBase(routerBasename);
    let localPath = fullPathname || '/';
    if (hostBase !== '/') {
      if (!localPath.toLowerCase().startsWith(hostBase.toLowerCase())) {
        return undefined;
      }
      const next = localPath.charAt(hostBase.length);
      if (next && next !== '/') {
        return undefined;
      }
      localPath = localPath.slice(hostBase.length) || '/';
    }

    const decodedLocal = decodePath(localPath.split(/[?#]/, 1)[0]);
    const pathSegments = decodedLocal
      .replace(/^\/+|\/+$/g, '')
      .split('/')
      .filter(Boolean);
    const trimmed = rawPattern.trim().replace(/^\/+|\/+$/g, '');
    const variants = trimmed ? explodeOptional(trimmed) : [''];
    let best:
      { matched: true; pathnameBase: string; score: number } | undefined;

    for (const variant of variants) {
      let pattern = variant.replace(/^\/+|\/+$/g, '');
      let hasSplat = false;
      if (pattern === '*') {
        hasSplat = true;
        pattern = '';
      } else if (pattern.endsWith('/*')) {
        hasSplat = true;
        pattern = pattern.slice(0, -2);
      } else if (pattern.endsWith('*') && pattern !== '*') {
        hasSplat = true;
        pattern = pattern.slice(0, -1).replace(/\/+$/, '');
      }

      const patternSegments = pattern ? pattern.split('/').filter(Boolean) : [];
      if (!hasSplat && pathSegments.length !== patternSegments.length) {
        continue;
      }
      if (hasSplat && pathSegments.length < patternSegments.length) {
        continue;
      }

      let matched = true;
      const totalSegs = patternSegments.length + (hasSplat ? 1 : 0) || 1;
      let score = totalSegs + (hasSplat ? -2 : 0);
      if (patternSegments.length === 0 && !hasSplat) {
        score += 1;
      }
      for (let i = 0; i < patternSegments.length; i++) {
        const expected = patternSegments[i];
        const actual = pathSegments[i];
        if (expected.startsWith(':')) {
          if (!actual) {
            matched = false;
            break;
          }
          score += 3;
        } else if (expected.toLowerCase() !== actual.toLowerCase()) {
          matched = false;
          break;
        } else {
          score += 10;
        }
      }
      if (!matched) continue;
      if (!best || score > best.score) {
        const localMatchedBase = patternSegments.length
          ? `/${pathSegments.slice(0, patternSegments.length).join('/')}`
          : '/';
        best = {
          matched: true,
          pathnameBase: normalizeBase(addBase(localMatchedBase, hostBase)),
          score,
        };
      }
    }
    return best;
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
      discoveredMeta?: {
        moduleName: string;
        exposeKey: string;
        versionOrUrl?: unknown;
        rootBasename?: string;
      };
    };
    const candidates: CandidateRoute[] = [];
    const pathname = win.location.pathname || '/';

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
    const rootContext = Array.isArray(discoveryData?.contexts)
      ? discoveryData.contexts.find((c: any) => c && c.mountId === 'root')
      : undefined;
    const discoveredRoutes =
      rootContext?.routes ||
      discoveryData?.mounts?.root?.routes ||
      discoveryData?.routes;
    const discoveredRootBasename =
      typeof rootContext?.basename === 'string' && rootContext.basename.trim()
        ? normalizeBase(rootContext.basename)
        : undefined;
    if (Array.isArray(discoveredRoutes)) {
      let bestDiscovered: { item: any; score: number } | undefined;
      let hasUnsupported = false;
      const discoveryMatchBase =
        discoveredRootBasename ?? config.routerBasename;
      for (const item of discoveredRoutes) {
        if (!item || typeof item.route !== 'string' || !item.route.trim()) {
          continue;
        }
        if (isUnsupportedPattern(item.route)) {
          hasUnsupported = true;
          break;
        }
        const m = matchRoutePattern(item.route, pathname, discoveryMatchBase);
        if (m && (!bestDiscovered || m.score > bestDiscovered.score)) {
          bestDiscovered = { item, score: m.score };
        }
      }
      const winner = hasUnsupported ? undefined : bestDiscovered?.item;
      if (
        winner &&
        typeof winner.moduleName === 'string' &&
        winner.moduleName.trim() &&
        typeof winner.expose === 'string' &&
        winner.expose.trim()
      ) {
        const modName = winner.moduleName.trim();
        const verOrUrl =
          typeof winner.versionOrUrl === 'string'
            ? winner.versionOrUrl.trim()
            : winner.versionOrUrl;
        const normExp = normalizeExpose(winner.expose);
        const exposeKey = normExp === '.' ? '.' : `./${normExp}`;
        const mod = normExp === '.' ? modName : `${modName}/${normExp}`;
        candidates.push({
          route: winner.route,
          module: mod,
          inferBasename: true,
          props: winner.props,
          explicit: false,
          version: typeof verOrUrl === 'string' ? verOrUrl : undefined,
          discoveredMeta: {
            moduleName: modName,
            exposeKey,
            versionOrUrl: verOrUrl,
            rootBasename: discoveredRootBasename,
          },
        });
      }
    }

    if (!candidates.length) {
      return Boolean(discoveryData || moduleInfo);
    }

    let needsDeferredSnapshot = false;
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

    for (const candidate of candidates) {
      const matched = matchRoutePattern(
        candidate.route,
        pathname,
        candidate.discoveredMeta?.rootBasename ?? config.routerBasename,
      );
      if (!matched) continue;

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
      const baseProps =
        candidate.props && typeof candidate.props === 'object'
          ? candidate.props
          : {};
      const props = candidate.discoveredMeta
        ? {
            ...baseProps,
            __modern_mf_mount_id__: `root::${normalizeBase(basename || '/')}::${candidate.discoveredMeta.moduleName}::${candidate.discoveredMeta.exposeKey}`,
            __modern_mf_consumer__: {
              moduleName: candidate.discoveredMeta.moduleName,
              expose: candidate.discoveredMeta.exposeKey,
              versionOrUrl: candidate.discoveredMeta.versionOrUrl,
            },
          }
        : baseProps;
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
