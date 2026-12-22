import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '..');

test('publishes a release manifest from both builder plugins after a successful build', async () => {
  const app = await createIsolatedTestApp(fixture);
  try {
    const build = await modernBuild(app.appDir);
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);

    const dist = path.join(app.appDir, 'dist');
    const html = await readFile(
      path.join(dist, 'html/index/index.html'),
      'utf8',
    );
    // Match a real src attribute, not data-src or text inside another attribute.
    const scripts = Array.from(
      html.matchAll(
        /<script(?=\s|>)(?:[^>"']|"[^"]*"|'[^']*')*?\ssrc="\/([^"]+)"/g,
      ),
      match => match[1],
    );
    expect(scripts.length).toBeGreaterThan(0);
    const expectedInventory = await Promise.all(
      scripts.map(async script => {
        const content = await readFile(path.join(dist, script));
        expect(content.length, script).toBeGreaterThan(0);
        return {
          path: script,
          sha256: createHash('sha256').update(content).digest('hex'),
        };
      }),
    );

    const release = JSON.parse(
      await readFile(path.join(dist, 'release-manifest.json'), 'utf8'),
    );
    expect(release.scripts).toEqual(expectedInventory);
    expect(release.contributions).toEqual(
      [
        'before-create-compiler',
        'after-create-compiler',
        'before-build',
        'after-build',
      ].flatMap(phase =>
        ['entry-inventory', 'script-integrity'].map(plugin => ({
          phase,
          plugin,
        })),
      ),
    );
  } finally {
    await app.cleanup();
  }
});
