import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/rsc-closing-tags');

// Read the wire response. A DOM parser would silently repair misplaced end tags.
test.each(['dev', 'serve'])(
  '%s finishes the RSC document after delivering its page data',
  async mode => {
    const fixture = await createIsolatedTestApp(source);
    let app: ChildProcess | undefined;
    try {
      const port = await getPort();
      if (mode === 'serve') {
        const build = await modernBuild(fixture.appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        app = await modernServe(fixture.appDir, port);
      } else app = await launchApp(fixture.appDir, port);
      const response = await fetch(`http://127.0.0.1:${port}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html.match(/<\/body\s*>/gi)).toHaveLength(1);
      expect(html.match(/<\/html\s*>/gi)).toHaveLength(1);
      const body = html.match(
        /<body\b[^>]*>([\s\S]*)<\/body\s*>\s*<\/html\s*>\s*$/i,
      );
      expect(body).not.toBeNull();
      const dataScripts = [
        ...body![1].matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
      ];
      // Identify the payload through the app's page content, not an internal queue name.
      expect(
        dataScripts.some(([, text]) =>
          text.includes('Follow the guides to use all features of Modern.js.'),
        ),
      ).toBe(true);
    } finally {
      if (app) await killApp(app);
      await fixture.cleanup();
    }
  },
);
