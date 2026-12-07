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

  it('cancels the locked Flight reader and releases lock when downstream HTML stream is cancelled mid-flight', () => {
    const cancelScript = `
      globalThis.__rspack_rsc_manifest__ = {
        clientManifest: {},
        moduleLoading: { prefix: '/' },
        serverManifest: {},
        serverConsumerModuleMap: {},
        entryCssFiles: {},
        entryJsFiles: [],
      };
      globalThis.RSPACK_RSC_MANIFEST = globalThis.__rspack_rsc_manifest__;

      let readerCancelReasons = [];
      const origReaderCancel = ReadableStreamDefaultReader.prototype.cancel;
      ReadableStreamDefaultReader.prototype.cancel = function(reason) {
        readerCancelReasons.push(reason);
        return origReaderCancel.call(this, reason);
      };

      const React = await import('react');
      const { renderCSRWithRSC } = await import('@modern-js/render/rsc');

      function HangingAsync() {
        return new Promise(() => {});
      }
      const rscRoot = React.createElement(
        React.Suspense,
        { fallback: React.createElement('span', null, 'loading') },
        React.createElement(HangingAsync),
      );

      const response = await renderCSRWithRSC({
        html: '<!DOCTYPE html><html><head></head><body><div id="root">shell</div></body></html>',
        rscRoot,
      });

      const reader = response.body.getReader();
      const first = await reader.read();
      await new Promise(r => setTimeout(r, 20));
      await reader.cancel('client-disconnected');
      await new Promise(r => setTimeout(r, 20));

      console.log(JSON.stringify({
        gotFirstChunk: !first.done && first.value.byteLength > 0,
        readerCancelReasons,
      }));
    `;
    const output = execFileSync(
      process.execPath,
      ['--conditions=react-server', '--input-type=module', '-e', cancelScript],
      {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(output.trim());
    expect(parsed.gotFirstChunk).toBe(true);
    // Outer HTML response reader + inner locked RSC Flight reader must receive 'client-disconnected' without hanging
    expect(
      parsed.readerCancelReasons.filter(
        (r: unknown) => r === 'client-disconnected',
      ).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('injects 1 MiB non-UTF-8 binary RSC payload via renderCSRWithRSC without RangeError stack overflow', () => {
    const binaryScript = `
      globalThis.__rspack_rsc_manifest__ = {
        clientManifest: {},
        moduleLoading: { prefix: '/' },
        serverManifest: {},
        serverConsumerModuleMap: {},
        entryCssFiles: {},
        entryJsFiles: [],
      };
      globalThis.RSPACK_RSC_MANIFEST = globalThis.__rspack_rsc_manifest__;

      const React = await import('react');
      const { renderCSRWithRSC } = await import('@modern-js/render/rsc');

      // Pass a 1 MiB 0xFF Uint8Array prop into RSC tree so Flight emits a 1 MiB binary chunk
      const oneMiB = new Uint8Array(1024 * 1024).fill(0xff);
      const rscRoot = React.createElement('div', { 'data-len': oneMiB.byteLength }, oneMiB);

      const response = await renderCSRWithRSC({
        html: '<!DOCTYPE html><html><head></head><body><div id="root"></div></body></html>',
        rscRoot,
      });
      const html = await response.text();
      console.log(JSON.stringify({ len: html.length, hasClose: html.includes('</body></html>') }));
    `;
    const output = execFileSync(
      process.execPath,
      ['--conditions=react-server', '--input-type=module', '-e', binaryScript],
      {
        cwd: path.resolve(__dirname, '..'),
        encoding: 'utf8',
      },
    );
    const parsed = JSON.parse(output.trim());
    expect(parsed.len).toBeGreaterThan(1024 * 1024);
    expect(parsed.hasClose).toBe(true);
  });
});
