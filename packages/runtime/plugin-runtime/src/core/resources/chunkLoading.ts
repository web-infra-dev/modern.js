import type { BundlerRuntime, ChunkLoad } from './bundler';
import { getChunkRequestSource } from './requestSource';
import type { ChunkId } from './types';

/**
 * Wrap the bundler's chunk loading, once per bundle. `onRequest` is told
 * about every chunk the page asks for, with whether the router asked for it
 * to prefetch a route for `<Link prefetch>`; the function it returns is called
 * when the chunk is loaded.
 *
 * Returns `capture`, which calls a loader without loading anything and
 * returns the ids of the chunks it asked for.
 */
export const wrapChunkLoading = (
  bundler: BundlerRuntime | undefined,
  onRequest: (chunkId: ChunkId, fromLink: boolean) => (() => void) | undefined,
) => {
  let capturing: ChunkId[] | undefined;
  const original = bundler?.load;
  if (bundler && original && !(original as { __rs?: true }).__rs) {
    const wrapped = ((chunkId, ...args) => {
      if (capturing) {
        capturing.push(chunkId);
        return new Promise(() => undefined);
      }
      const onLoaded = onRequest(chunkId, getChunkRequestSource() === 'link');
      const result = original(chunkId, ...args);
      if (onLoaded) {
        result.then(onLoaded, () => undefined);
      }
      return result;
    }) as ChunkLoad & { __rs?: true };
    wrapped.__rs = true;
    bundler.setLoad(wrapped);
  }
  return (loader: () => unknown) => {
    const chunkIds: ChunkId[] = [];
    capturing = chunkIds;
    try {
      const result = loader() as Promise<unknown> | undefined;
      // The captured promise never settles; nothing should observe it.
      result?.catch?.(() => undefined);
    } catch {
      // A loader that throws synchronously has nothing to prefetch.
    } finally {
      capturing = undefined;
    }
    return chunkIds;
  };
};
