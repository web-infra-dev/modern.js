import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readCoverageFiles,
  readScriptCoverage,
} from '../core/coverage-mutants.mjs';
import { realPath } from '../core/mutation-runtime.mjs';
import { bundleScope, readBundleMap } from './node-bundle-map.mjs';

const coverageRoots = ({ app, testRoot }) => [app, testRoot].map(realPath);
const captureDir = dir => path.join(dir, 'node-bundles');
// Rstest assigns these URLs to its own in-memory test modules, not app bundles.
const rstestOutput = ({ testRoot }) =>
  path.join(realPath(testRoot), 'dist', '.rstest-temp');

export function prepareNodeBundleCoverage(dir, ctx) {
  const bundleDir = captureDir(dir);
  const capture = {
    dir: bundleDir,
    roots: coverageRoots(ctx),
    testOutput: rstestOutput(ctx),
  };
  mkdirSync(bundleDir);
  return {
    env: {
      NODE_V8_COVERAGE: dir,
      BEHAVIOR_NODE_BUNDLE_CAPTURE: JSON.stringify(capture),
    },
    collect: inScope => collectCapturedBundles(dir, capture, inScope),
  };
}

export function collectBundled(dir, ctx, inScope) {
  const { physicalFile } = bundleScope(coverageRoots(ctx));
  const bundles = new Map();
  const entries = [];
  for (const rawScriptCoverage of readScriptCoverage(dir)) {
    if (!rawScriptCoverage.url.startsWith('file:')) continue;
    const file = physicalFile(fileURLToPath(rawScriptCoverage.url));
    if (!file || inScope(file)) continue;
    if (!bundles.has(file))
      bundles.set(
        file,
        readBundleMap(readFileSync(file, 'utf8'), file, physicalFile),
      );
    const bundle = bundles.get(file);
    if (bundle.map) entries.push({ ...bundle, rawScriptCoverage });
  }
  return entries;
}

function collectCapturedBundles(dir, capture, inScope) {
  const { inside } = bundleScope(capture.roots, capture.testOutput);
  const snapshotFiles = new Set(readdirSync(capture.dir));
  const snapshots = new Map();
  const entries = [];
  const gaps = new Set();
  const unmapped = new Map();
  for (const { name, result } of readCoverageFiles(dir)) {
    const producer = /^coverage-(\d+)-\d+-(\d+)\.json$/.exec(name);
    for (const rawScriptCoverage of result) {
      const { url, scriptId, functions } = rawScriptCoverage;
      if (!url.startsWith('file:')) continue;
      const file = fileURLToPath(url);
      if (!functions.some(fn => fn.ranges.some(range => range.count > 0)))
        continue;
      const key =
        producer && /^\d+$/.test(scriptId)
          ? `${producer[1]}-${producer[2]}-${scriptId}.json`
          : null;
      const hasSnapshot = snapshotFiles.has(key);
      if (!inside(file) && !hasSnapshot) {
        // Normally out of scope. If the same URL path was captured as an
        // in-scope symlink in the other mode, this needs a coverage diagnosis.
        unmapped.set(file, { namedFile: file, url });
        continue;
      }
      if (inScope(file)) continue;
      if (hasSnapshot && !snapshots.has(key)) {
        let snapshot;
        try {
          snapshot = JSON.parse(
            readFileSync(path.join(capture.dir, key), 'utf8'),
          );
        } catch {
          // Never reread the bundle/map here: a later build can replace both.
        }
        snapshots.set(key, snapshot);
      }
      const snapshot = snapshots.get(key);
      const matches = snapshot?.url === url;
      if (
        matches &&
        (snapshot.excluded || (inside(snapshot.file) && snapshot.noMap))
      ) {
        unmapped.set(key, {
          namedFile: file,
          file: snapshot.file,
          digest: snapshot.digest,
          url,
        });
        continue;
      }
      if (
        matches &&
        inside(snapshot.file) &&
        snapshot.map &&
        inside(snapshot.mapFile) &&
        typeof snapshot.text === 'string' &&
        functions.every(fn =>
          fn.ranges.every(range => range.endOffset <= snapshot.text.length),
        )
      ) {
        entries.push({
          text: snapshot.text,
          map: snapshot.map,
          mapPath: snapshot.mapPath,
          file: snapshot.file,
          namedFile: file,
          digest: snapshot.digest,
          rawScriptCoverage,
        });
        continue;
      }
      gaps.add(
        `${url} (${key ?? name}: ${(matches && snapshot.unavailable) || 'missing or mismatched snapshot'})`,
      );
    }
  }
  return { entries, gaps: [...gaps], unmapped: [...unmapped.values()] };
}

function mapIdentity({ map, mapPath }) {
  return JSON.stringify([
    path.dirname(mapPath),
    map.sourceRoot,
    map.sources,
    map.sourcesContent,
    map.mappings,
  ]);
}

// createIsolatedTestApp uses mkdtemp, and some probes build under on/ and
// off/. Preserve the fixture prefix, output directories and entry name.
// This key can flag missing evidence, never supply a map for another script.
function comparisonPaths(file, mode) {
  if (!file) return [];
  const parts = file.split(path.sep);
  const paths = [];
  for (let i = 0; i < parts.length - 1; i++) {
    parts[i] = parts[i].replace(
      /^(\.?isolated-.*-)[a-zA-Z0-9]{6}$/,
      '$1<temp>',
    );
  }
  // A rebuild can change both the bytes and the content hash. Only mask
  // a delimited hex suffix immediately before the script extension.
  const name = parts.at(-1);
  parts[parts.length - 1] = name.replace(
    /([.-])[a-f\d]{8,64}(?=\.[cm]?js$)/i,
    '$1<hash>',
  );
  // A fixed ancestor can itself be called "on" or "off". Always retain
  // the original layout and vary only one mode directory at a time.
  paths.push(parts.join(path.sep));
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === mode) paths.push(parts.with(i, '<mode>').join(path.sep));
  }
  return paths;
}

export function incompleteNodeBundleCoverage(modes) {
  const mapped = Object.values(modes).flatMap(mode => mode.entries);
  const files = new Set(mapped.flatMap(entry => [entry.file, entry.namedFile]));
  const outputs = Object.fromEntries(
    Object.entries(modes).map(([mode, { entries }]) => [
      mode,
      new Set(
        entries.flatMap(({ file, namedFile }) => [
          ...comparisonPaths(file, mode),
          ...comparisonPaths(namedFile, mode),
        ]),
      ),
    ]),
  );
  function missingCounterpart(file, mode) {
    const other = outputs[mode === 'on' ? 'off' : 'on'];
    return comparisonPaths(file, mode).some(key => other.has(key));
  }
  const digests = new Set(mapped.map(entry => entry.digest));
  const duplicates = new Map();
  const conflicts = new Set();
  // Identical compiled bytes do not authenticate an external map. Refuse
  // attribution if the same V8 URL is observed with different mappings.
  const key = entry => `${entry.rawScriptCoverage.url}\0${entry.digest}`;
  for (const entry of mapped) {
    const previous = duplicates.get(key(entry));
    if (!previous) duplicates.set(key(entry), entry);
    else if (
      previous.map !== entry.map &&
      mapIdentity(previous) !== mapIdentity(entry)
    )
      conflicts.add(key(entry));
  }
  return Object.fromEntries(
    Object.entries(modes).map(([mode, { entries, gaps, unmapped }]) => [
      mode,
      [
        ...new Set([
          ...gaps,
          ...entries
            .filter(entry => conflicts.has(key(entry)))
            .map(
              ({ rawScriptCoverage }) =>
                `${rawScriptCoverage.url} (conflicting source maps for identical compiled bytes)`,
            ),
          ...unmapped
            .filter(
              ({ namedFile, file, digest }) =>
                files.has(namedFile) ||
                files.has(file) ||
                missingCounterpart(namedFile, mode) ||
                missingCounterpart(file, mode) ||
                (digest && digests.has(digest)),
            )
            .map(({ url }) => `${url} (no map for an observed bundle)`),
        ]),
      ],
    ]),
  );
}
