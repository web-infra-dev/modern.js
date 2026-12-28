import path from 'node:path';
import { JS_EXTENSIONS } from '@modern-js/utils';
import type { Rspack } from '@rsbuild/core';
import { generateClient } from './generateClient';

type Context = {
  mapFile: string;
  loaderId: string;
  clientData?: string | boolean;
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
    const ext = path.extname(this.resourcePath);
    // Older route manifests only carry a boolean flag for the sibling module.
    const request =
      options.clientData === true
        ? `./${path.basename(this.resourcePath, ext).replace(/\.(data|loader)$/, '.data.client')}`
        : decodeURIComponent(options.clientData);
    const resolve = this.getResolve({
      extensions: ext
        ? [ext, ...JS_EXTENSIONS.filter(candidate => candidate !== ext)]
        : [...JS_EXTENSIONS],
      fullySpecified: false,
    });
    let clientModule: string | false | undefined;
    try {
      clientModule = await resolve(path.dirname(this.resourcePath), request);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Cannot resolve client loader ${request} for ${this.resourcePath}: ${reason}`,
        { cause: error },
      );
    }
    if (!clientModule) {
      throw new Error(
        `Cannot resolve client loader ${request} for ${this.resourcePath}`,
      );
    }
    const reexports = options.inline ? '*' : '{ default }';
    return `export ${reexports} from ${JSON.stringify(clientModule)};`;
  }

  const code = generateClient({
    inline: options.inline,
    action: options.action,
    routeId: options.routeId,
  });

  return code;
}
