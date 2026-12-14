export const RSC_ASSET_PREFIX_SYMBOL = Symbol.for(
  'modern-js.mf.rsc.asset-prefix',
);

export type RscManifestShape =
  | {
      moduleLoading?: { prefix?: string; crossOrigin?: string | null };
      entryCssFiles?: Record<string, string[]>;
    }
  | undefined;

function normalizePrefix(prefix: string): string {
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

export function resolveRscAssetPrefix(
  info: unknown,
  buildAssetPrefix: string,
): string | undefined {
  const runtimePrefix =
    info && typeof info === 'object'
      ? (info as Record<symbol, unknown>)[RSC_ASSET_PREFIX_SYMBOL]
      : undefined;
  if (typeof runtimePrefix === 'string' && runtimePrefix) {
    return normalizePrefix(runtimePrefix);
  }
  return buildAssetPrefix ? normalizePrefix(buildAssetPrefix) : undefined;
}

export function resolveRscModuleLoading(
  manifest: RscManifestShape,
  info: unknown,
  buildAssetPrefix: string,
) {
  const base = manifest?.moduleLoading;
  const prefix = resolveRscAssetPrefix(info, buildAssetPrefix);
  if (!prefix) {
    return base?.prefix ? { ...base, prefix: base.prefix } : undefined;
  }
  return { ...(base || {}), prefix };
}

/**
 * Synchronously apply a per-request `moduleLoading` object to the RSC manifest
 * while invoking `fn` (such as `createFromReadableStream`), which captures the
 * object reference synchronously on entry. Restores the previous reference in
 * `finally` so concurrent async streams never interfere.
 */
export function withRscModuleLoading<T>(
  manifest: RscManifestShape,
  moduleLoading: { prefix?: string; crossOrigin?: string | null } | undefined,
  fn: () => T,
): T {
  if (!manifest || !moduleLoading) return fn();
  const previous = manifest.moduleLoading;
  manifest.moduleLoading = moduleLoading;
  try {
    return fn();
  } finally {
    manifest.moduleLoading = previous;
  }
}

export function resolveRscEntryCssFiles(
  manifest: RscManifestShape,
  info: unknown,
  buildAssetPrefix: string,
  containerName: string,
): string[] {
  const entryCss = manifest?.entryCssFiles;
  if (!entryCss) return [];
  const scopedCss =
    containerName && Array.isArray(entryCss[containerName])
      ? entryCss[containerName]
      : undefined;
  const rawFiles =
    scopedCss && scopedCss.length > 0
      ? scopedCss
      : Object.values(entryCss).flat();
  const files = [...new Set(rawFiles)];
  const prefix = resolveRscAssetPrefix(info, buildAssetPrefix);
  if (!prefix) return files;
  return files.map(file =>
    /^[a-z][a-z\d+.-]*:/i.test(file)
      ? file
      : new URL(file.replace(/^\/+/, ''), prefix).href,
  );
}

export async function renderRscHtmlStream(
  renderToReadableStream: (
    element: any,
    options: {
      identifierPrefix?: string;
      nonce?: string;
      signal?: AbortSignal;
    },
  ) => Promise<ReadableStream<Uint8Array>>,
  element: unknown,
  info: {
    identifierPrefix?: string;
    nonce?: string;
    signal: AbortSignal;
  },
) {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort(info.signal.reason);
  info.signal.addEventListener('abort', onAbort, { once: true });
  if (info.signal.aborted) onAbort();
  const stream = await renderToReadableStream(element, {
    identifierPrefix: info.identifierPrefix,
    nonce: info.nonce,
    signal: abortController.signal,
  });
  return {
    stream,
    abort() {
      info.signal.removeEventListener('abort', onAbort);
      abortController.abort();
    },
  };
}
