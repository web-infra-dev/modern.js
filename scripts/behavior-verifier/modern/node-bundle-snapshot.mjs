import { createHash } from 'node:crypto';
import { linkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';
import {
  bundleScope,
  readBundleMap,
  resolvedFile,
} from './node-bundle-map.mjs';

export function captureNodeBundles({ dir, roots, testOutput }) {
  const { inside, physicalFile } = bundleScope(roots, testOutput);
  // This local session observes the compiled script without changing loaders
  // or opening a debugging port. V8's coverage file still proves execution.
  const session = new Session();
  session.connect();
  session.post('Debugger.setSkipAllPauses', { skip: true });
  let replayed = true;
  session.on(
    'Debugger.scriptParsed',
    ({ params: { scriptId, url, sourceMapURL } }) => {
      if (!/^\d+$/.test(scriptId) || !url.startsWith('file:')) return;
      try {
        if (new URL(url).hostname) return;
        const namedFile = fileURLToPath(url);
        const file = resolvedFile(namedFile);
        if (!inside(file) && !inside(namedFile)) return;
        const record = (file, bundle) => {
          const out = path.join(
            dir,
            `${process.pid}-${threadId}-${scriptId}.json`,
          );
          const tmp = `${out}.tmp`;
          writeFileSync(tmp, JSON.stringify({ url, file, ...bundle }));
          try {
            linkSync(tmp, out);
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            // A reused identity must not silently replace earlier evidence.
            writeFileSync(
              tmp,
              JSON.stringify({
                url,
                file,
                unavailable: 'duplicate script identity',
              }),
            );
            renameSync(tmp, out);
          } finally {
            rmSync(tmp, { force: true });
          }
        };
        if (file && !inside(file)) return record(namedFile, { excluded: true });
        if (!file || !statSync(file).isFile())
          return record(namedFile, { unavailable: 'not a local regular file' });
        const compiled = { url, sourceMapURL, replayed };
        session.post(
          'Debugger.getScriptSource',
          { scriptId },
          (error, result) => {
            try {
              if (error || typeof result?.scriptSource !== 'string') return;
              const text = result.scriptSource;
              const bundle = readBundleMap(text, file, physicalFile, compiled);
              const digest =
                bundle.map || bundle.noMap
                  ? createHash('sha256').update(text, 'utf16le').digest('hex')
                  : undefined;
              record(file, { ...bundle, digest });
            } catch {
              // Missing evidence is diagnosed by the collector, never by the app.
            }
          },
        );
      } catch {
        // Evidence collection must not interrupt application code or shutdown.
      }
    },
  );
  session.post('Debugger.enable', () => {
    replayed = false;
  });
}
