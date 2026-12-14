import { documentPlugin } from '../../src/cli';

describe('documentPlugin CLI compiler concurrency', () => {
  it('only registers the Document child compiler on web targets (skips server and webworker)', async () => {
    const configCallbacks: Array<() => Record<string, any>> = [];
    const plugin = documentPlugin();
    await plugin.setup({
      config: (cb: () => Record<string, any>) => {
        configCallbacks.push(cb);
      },
      getConfig: () => ({}),
      getAppContext: () => ({}),
      getNormalizedConfig: () => ({}),
    } as any);

    const bundlerChain = configCallbacks
      .map(cb => cb()?.tools?.bundlerChain)
      .find(Boolean);
    expect(bundlerChain).toBeTypeOf('function');

    const registeredPlugins: string[] = [];
    const makeChain = () => ({
      plugin: (name: string) => ({
        use: () => {
          registeredPlugins.push(name);
        },
      }),
    });

    bundlerChain(makeChain(), { isServer: true, isWebWorker: false });
    bundlerChain(makeChain(), { isServer: false, isWebWorker: true });
    expect(registeredPlugins).toEqual([]);

    bundlerChain(makeChain(), { isServer: false, isWebWorker: false });
    expect(registeredPlugins).toEqual(['modernjs-document-child-compiler']);
  });
});
