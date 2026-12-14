import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

test('emits the client entry script without generating entry HTML when tools.htmlPlugin is false', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    path.resolve(__dirname, '..'),
  );
  try {
    const result = await modernBuild(appDir);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);

    const distDir = path.join(appDir, 'dist');
    const files = (
      await readdir(distDir, { recursive: true, withFileTypes: true })
    ).filter(file => file.isFile());
    const entry = files.find(
      file =>
        file.parentPath === path.join(distDir, 'static/js') &&
        /^index(?:\.[^.]+)?\.js$/.test(file.name),
    );
    expect(entry, 'missing client entry script').toBeDefined();
    expect(
      (await stat(path.join(entry!.parentPath, entry!.name))).size,
    ).toBeGreaterThan(0);

    // This fixture has no user-supplied HTML to copy into dist.
    const htmlFiles = files.filter(file => /\.html$/i.test(file.name));
    expect(
      htmlFiles.map(file =>
        path.relative(distDir, path.join(file.parentPath, file.name)),
      ),
    ).toEqual([]);
  } finally {
    await cleanup();
  }
});
