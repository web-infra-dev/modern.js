import { readFileSync, rmSync } from 'node:fs';
import path from 'path';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 60 * 2, hookTimeout: 1000 * 60 * 2 });

const projectDir = path.resolve(__dirname, '..');

describe('ssg', () => {
  test('builds localized static entry pages for the configured language routes', async () => {
    const isolated = await createIsolatedTestApp(projectDir);
    try {
      const distSsg = path.join(isolated.appDir, 'dist-ssg');
      rmSync(distSsg, { recursive: true, force: true });

      const build = await modernBuild(isolated.appDir, [
        '--config',
        'modern.ssg.config.ts',
      ]);
      expect(build.code, build.stderr).toBe(0);

      const zhContent = readFileSync(
        path.join(distSsg, 'html/index/zh/index.html'),
        'utf-8',
      );
      const enContent = readFileSync(
        path.join(distSsg, 'html/index/en/index.html'),
        'utf-8',
      );
      expect(zhContent).toContain('你好，世界');
      expect(enContent).toContain('Hello World');
    } finally {
      await isolated.cleanup();
    }
  });
});
