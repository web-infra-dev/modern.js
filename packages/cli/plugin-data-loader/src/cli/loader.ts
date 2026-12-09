import path from 'path';
import { promisify } from 'util';
import { JS_EXTENSIONS, logger } from '@modern-js/utils';
import type { Rspack } from '@rsbuild/core';
import { generateClient } from './generateClient';

const getClientDataCandidates = (resourcePath: string): string[] => {
  const sameExtPath = resourcePath.includes('.loader.')
    ? resourcePath.replace('.loader.', '.data.client.')
    : resourcePath.replace('.data.', '.data.client.');
  const ext = path.extname(sameExtPath);
  const basePath = ext ? sameExtPath.slice(0, -ext.length) : sameExtPath;

  return [
    sameExtPath,
    ...JS_EXTENSIONS.filter(candidateExt => candidateExt !== ext).map(
      candidateExt => `${basePath}${candidateExt}`,
    ),
  ];
};

type Context = {
  mapFile: string;
  loaderId: string;
  clientData?: boolean;
  action: boolean;
  inline: boolean;
  routeId: string;
  retain: boolean;
};

export default async function loader(
  this: Rspack.LoaderContext<Context>,
  source: string,
) {
  this.cacheable();
  const target = this._compiler?.options.target;

  const shouldSkip = (compileTarget: string) => {
    return (
      target === compileTarget ||
      (Array.isArray(target) && (target as string[]).includes(compileTarget))
    );
  };

  if (
    shouldSkip('node') ||
    shouldSkip('webworker') ||
    shouldSkip('async-node')
  ) {
    return source;
  }

  const { resourceQuery } = this;
  // parse options from resouceQuery
  const options = resourceQuery
    .slice(1)
    .split('&')
    .reduce(
      (pre, cur) => {
        const [key, value] = cur.split('=');
        if (key && value) {
          pre[key] =
            value === 'true' ? true : value === 'false' ? false : value;
        }
        return pre;
      },
      {} as Record<string, any>,
    );

  if (!options.loaderId || options.retain) {
    return source;
  }

  if (options.clientData) {
    const readFile = promisify(this.fs.readFile);
    const candidates = getClientDataCandidates(this.resourcePath);

    for (const candidatePath of candidates) {
      try {
        const clientDataContent = await readFile(candidatePath);
        this.addDependency(candidatePath);
        return clientDataContent;
      } catch {
        // Try next supported JS/TS extension before falling back.
      }
    }

    logger.error(
      `Failed to read the clientData file for ${this.resourcePath} (tried: ${candidates.join(', ')})`,
    );
  }

  const code = generateClient({
    inline: options.inline,
    action: options.action,
    routeId: options.routeId,
  });

  return code;
}
