import path from 'node:path';
import { createDebugger } from '@modern-js/utils';

export const debug = createDebugger('server');

export const isPathInsideDirectory = (
  filepath: string,
  directory: string,
): boolean => {
  const relativePath = path.relative(directory, path.resolve(filepath));

  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
};
