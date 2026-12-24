import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

it('publishes a static HTML file for every one of 10,000 user URLs', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    join(__dirname, '../fixtures/mega-list-routes'),
  );
  try {
    const build = await modernBuild(appDir);
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const root = join(appDir, 'dist/html/index');
    const htmlFiles = (await readdir(root, { recursive: true })).filter(
      file => file.startsWith(`user${sep}`) && file.endsWith('.html'),
    );
    expect(htmlFiles).toHaveLength(10_000);
    expect(new Set(htmlFiles)).toEqual(
      new Set(
        Array.from({ length: 10_000 }, (_, id) =>
          join('user', String(id), 'index.html'),
        ),
      ),
    );
    for (const id of [0, 100, 5_000, 9_999]) {
      const html = await readFile(
        join(root, 'user', String(id), 'index.html'),
        'utf8',
      );
      expect(html, String(id)).toContain(`>/user/${id}<`);
    }
  } finally {
    await cleanup();
  }
}, 120_000);
