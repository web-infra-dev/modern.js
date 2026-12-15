import type { IncomingHttpHeaders } from 'http';
import type { Monitors } from '@modern-js/types';
import * as ah from 'node:async_hooks';

const ASYNC_LOCAL_STORAGE_SYMBOL = Symbol.for(
  'modern-js.runtime-utils.async-local-storage',
);

function getSharedAsyncLocalStorage(): ah.AsyncLocalStorage<any> | undefined {
  if (typeof ah.AsyncLocalStorage === 'undefined') {
    return undefined;
  }
  const globalStore = globalThis as Record<symbol, unknown>;
  let instance = globalStore[ASYNC_LOCAL_STORAGE_SYMBOL] as
    ah.AsyncLocalStorage<any> | undefined;
  if (!instance) {
    instance = new ah.AsyncLocalStorage();
    globalStore[ASYNC_LOCAL_STORAGE_SYMBOL] = instance;
  }
  return instance;
}

const createStorage = <T>() => {
  const run = <O>(context: T, cb: () => O | Promise<O>): Promise<O> => {
    const storage = getSharedAsyncLocalStorage();
    if (!storage) {
      throw new Error(`Unable to use async_hook, please confirm the node version >= 12.17
        `);
    }

    return new Promise<O>((resolve, reject) => {
      storage.run(context, () => {
        try {
          return resolve(cb());
        } catch (error) {
          return reject(error);
        }
      });
    });
  };

  const useContext: () => T = () => {
    const storage = getSharedAsyncLocalStorage();
    if (!storage) {
      throw new Error(`Unable to use async_hook, please confirm the node version >= 12.17
        `);
    }
    const context = storage?.getStore();
    if (!context) {
      throw new Error(
        `Can't call useContext out of scope, make sure @modern-js/runtime-utils is a single version in node_modules`,
      );
    }

    return context;
  };

  const tryUseContext: () => T | undefined = () => {
    return getSharedAsyncLocalStorage()?.getStore();
  };

  return {
    run,
    useContext,
    tryUseContext,
  };
};

const storage = createStorage<{
  monitors?: Monitors;
  headers?: IncomingHttpHeaders;
  request?: Request;
  responseProxy?: {
    headers: Record<string, string>;
    status: number;
  };
  work?: { track<T>(work: Promise<T>): Promise<T> };
  activeDeferreds?: Map<string, unknown>;
  deferredScriptKeys?: Map<string, string[]>;
  serverPayload?: unknown;
}>();

type Storage = typeof storage;

export { storage, type Storage };

export const getAsyncLocalStorage = async (): Promise<Storage> => {
  return storage;
};
