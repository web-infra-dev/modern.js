import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  documentPlugin,
  writeDocumentEntryAtomically,
} from '../../src/document/cli';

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

  it('writes Document temp entry atomically without exposing empty content under concurrent writes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-doc-race-'));
    try {
      const target = path.join(tmpDir, 'document', '_entry_index.js');
      const v1 = 'export default { render: () => "v1" };';
      const v2 = 'export default { render: () => "v2" };';

      await writeDocumentEntryAtomically(target, v1);
      const statBefore = await fs.stat(target);

      // Identical content must skip rewriting.
      await writeDocumentEntryAtomically(target, v1);
      const statAfter = await fs.stat(target);
      expect(statAfter.ino).toBe(statBefore.ino);

      // Concurrent writes + reads must never observe a truncated 0-byte file.
      const observed: string[] = [];
      await Promise.all([
        ...Array.from({ length: 20 }, (_, i) =>
          writeDocumentEntryAtomically(target, i % 2 === 0 ? v1 : v2),
        ),
        ...Array.from({ length: 40 }, async () => {
          const content = await fs.readFile(target, 'utf-8');
          observed.push(content);
        }),
      ]);

      expect(observed.every(text => text === v1 || text === v2)).toBe(true);
      const remainingFiles = await fs.readdir(path.dirname(target));
      expect(remainingFiles).toEqual(['_entry_index.js']);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('retries transient Windows EPERM rename failures without leaving temp files behind', async () => {
    const { fs: utilsFs } = await import('@modern-js/utils');
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'modern-doc-eperm-'),
    );
    const originalRename = utilsFs.rename.bind(utilsFs);
    let attempts = 0;
    const renameSpy = rs.spyOn(utilsFs, 'rename').mockImplementation((async (
      src: string,
      dest: string,
    ) => {
      attempts += 1;
      if (attempts <= 2) {
        const err = new Error(
          'EPERM: operation not permitted',
        ) as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      }
      return originalRename(src, dest);
    }) as any);
    try {
      const target = path.join(tmpDir, 'document', '_entry_index.js');
      const content = 'export default { render: () => "retried" };';
      await writeDocumentEntryAtomically(target, content);
      expect(attempts).toBe(3);
      expect(await fs.readFile(target, 'utf-8')).toBe(content);
      expect(await fs.readdir(path.dirname(target))).toEqual([
        '_entry_index.js',
      ]);
    } finally {
      renameSpy.mockRestore();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
