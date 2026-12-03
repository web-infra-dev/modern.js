import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from '@rstest/core';

describe('@modern-js/render/rsc WinterTC Edge compatibility', () => {
  it('emits edge-native RSC imports with zero node:* dependencies and supports moduleLoading override under react-server', () => {
    const builtRscPath = path.resolve(
      __dirname,
      '../dist/esm/server/rsc/rsc.js',
    );
    const builtRsc = fs.readFileSync(builtRscPath, 'utf8');
    expect(builtRsc).toContain('react-server-dom-rspack/server.edge');
    expect(builtRsc).toContain('react-server-dom-rspack/client.edge');
    expect(builtRsc).not.toContain('react-server-dom-rspack/server.node');
    expect(builtRsc).not.toContain('react-server-dom-rspack/client.node');
    expect(builtRsc).not.toMatch(/from\s+["']node:/);
    // Ensure rslib define does not collapse manifest lookup into an unguarded bare read
    expect(builtRsc).toContain('globalThis.__rspack_rsc_manifest__');
    expect(builtRsc).toMatch(/try\s*\{\s*return __rspack_rsc_manifest__;/);

    const script = `
      globalThis.__rspack_rsc_manifest__ = {
        clientManifest: {},
        moduleLoading: { prefix: '/' },
        serverManifest: {},
        serverConsumerModuleMap: {},
        entryCssFiles: {},
        entryJsFiles: [],
      };
      const React = await import('react');
      const { renderRsc } = await import('@modern-js/render/rsc');
      const stream = renderRsc({
        element: React.createElement('div', null, 'hello-edge-rsc'),
        moduleLoading: { prefix: 'https://producer.example/' },
      });
      const text = await new Response(stream).text();
      const restoredPrefix = globalThis.__rspack_rsc_manifest__.moduleLoading.prefix;

      // Verify our renderRsc wrapper itself does not throw when __rspack_rsc_manifest__ is absent
      delete globalThis.__rspack_rsc_manifest__;
      let absentManifestTopFrame = null;
      try {
        renderRsc({
          element: React.createElement('span', null, 'no-manifest'),
          moduleLoading: { prefix: 'https://producer.example/' },
        });
      } catch (err) {
        absentManifestTopFrame = String(err?.stack || '').split('\\n')[1] || '';
      }

      console.log(JSON.stringify({
        text,
        restoredPrefix,
        absentManifestTopFrame,
      }));
    `;
    const output = execFileSync(
      process.execPath,
      ['--conditions=react-server', '--input-type=module', '-e', script],
      {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(output.trim());
    expect(parsed.text).toContain('hello-edge-rsc');
    expect(parsed.restoredPrefix).toBe('/');
    expect(parsed.absentManifestTopFrame).not.toContain('/server/rsc/rsc.js');
  });
});
