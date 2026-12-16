import path from 'node:path';
import type { MiddlewareHandler } from '@modern-js/server-runtime';
import { SERVER_BUNDLE_DIRECTORY } from '@modern-js/utils';
import { fileCache } from './fileCache';

const removeHost = (url: string): string => {
  try {
    const hasProtocol = url.includes('://');
    const hasDomain = hasProtocol || url.startsWith('//');
    return hasDomain
      ? new URL(hasProtocol ? url : `http:${url}`).pathname
      : url;
  } catch {
    return url;
  }
};

const createStaticMiddleware = (options: {
  assetPrefix: string;
  pwd: string;
  serverDirectory?: string;
}): MiddlewareHandler => {
  const {
    assetPrefix,
    pwd,
    serverDirectory = SERVER_BUNDLE_DIRECTORY,
  } = options;
  const prefixWithBundle = path.posix.join(
    '/',
    removeHost(assetPrefix),
    serverDirectory,
  );
  const root = path.resolve(pwd, serverDirectory);

  return async (c, next) => {
    const pathname = c.req.path;
    if (
      path.extname(pathname) !== '.js' ||
      !pathname.startsWith(`${prefixWithBundle}/`)
    ) {
      return next();
    }
    const filepath = path.resolve(
      root,
      `.${pathname.slice(prefixWithBundle.length)}`,
    );
    if (!filepath.startsWith(`${root}${path.sep}`)) return next();

    const fileResult = await fileCache.getFile(filepath);
    if (!fileResult) return next();

    c.header('Content-Type', 'application/javascript');
    c.header('Content-Length', String(Buffer.byteLength(fileResult.content)));
    return c.body(fileResult.content, 200);
  };
};

const createCorsMiddleware = (): MiddlewareHandler => {
  return async (c, next) => {
    if (path.extname(c.req.path)) {
      c.header('Access-Control-Allow-Origin', '*');
      c.header(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      );
      c.header('Access-Control-Allow-Headers', '*');
    }
    return next();
  };
};

export { createStaticMiddleware, createCorsMiddleware };
