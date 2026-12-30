import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import path from 'path';
import { fs as fse } from '@modern-js/utils';
import {
  getPort,
  killApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 60_000 });

dns.setDefaultResultOrder('ipv4first');

const appDir = path.resolve(__dirname, '../');
const distDir = path.join(appDir, 'dist');

test('delivers a runnable ESM custom server with TSX and shared imports', async () => {
  await fse.remove(distDir);

  try {
    const { code, stdout, stderr } = await modernBuild(appDir, [], {
      spawnOptions: { timeout: 30_000 },
    });
    expect(code, `${stdout}\n${stderr}`).toBe(0);

    const port = await getPort();
    const app = await modernServe(appDir, port);
    try {
      const response = await fetch(`http://localhost:${port}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-esm-tsx')).toBe('foo-tsx-shared-message');
    } finally {
      await killApp(app);
    }

    // Run the built entry with Node's own ESM loader, not Rstest's loader.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import config from './server/modern.server.js';
         if (!config) throw new Error('Missing default server configuration');`,
      ],
      {
        cwd: distDir,
        env: { ...process.env, NODE_OPTIONS: '' },
        timeout: 15000,
      },
    );

    // The TSX entry should not be shipped as source or preserved JSX.
    for (const extension of ['tsx', 'jsx']) {
      const sourceCopy = path.join(distDir, `server/foo/index.${extension}`);
      expect(await fse.pathExists(sourceCopy), sourceCopy).toBe(false);
    }
  } finally {
    await fse.remove(distDir);
  }
});
