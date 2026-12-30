import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

function isAppSource(name, { appDir, testFile }) {
  if (
    !name.startsWith(appDir + '/') ||
    name.toLowerCase() === testFile.toLowerCase()
  )
    return false;
  const parts = name.slice(appDir.length + 1).split('/');
  if (
    parts.some(
      part =>
        part.startsWith('.') ||
        /^(?:node_modules|tests?|__tests__|dist(?:-.*)?|coverage)$/i.test(part),
    )
  )
    return false;
  return !/^(?:package\.json$|pnpm-lock\.yaml$|rstest\.)|\.(?:test|spec)\./i.test(
    parts.at(-1),
  );
}

function regularFile(root, name) {
  let file = root;
  for (const part of name.split('/')) {
    assert.ok(
      part && part !== '.' && part !== '..' && !/[\\:]/.test(part),
      'Invalid path',
    );
    file = path.join(file, part);
    assert.ok(!lstatSync(file).isSymbolicLink(), 'Cannot patch through a link');
  }
  assert.ok(lstatSync(file).isFile(), 'Expected an existing file');
  return file;
}

// Git only sees ordinary copies of the selected files, never workspace links,
// the real index or even the isolated app's node_modules.
export function applyExample(temp, modern, input) {
  const cwd = mkdtempSync(path.join(temp, 'behavior-patch-'));
  try {
    const apply = (...args) =>
      execFileSync('git', ['apply', '-p1', ...args], {
        cwd,
        input,
        encoding: 'utf8',
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_CEILING_DIRECTORIES: path.dirname(cwd),
        },
      });
    assert.ok(!apply('--summary'), 'Only content edits are supported');
    const files = apply('--numstat', '-z')
      .split('\0')
      .filter(Boolean)
      .map(row => {
        const match = /^\d+\t\d+\t([^\t\r\n]+)$/.exec(row);
        assert.ok(match, 'Expected a text patch');
        const name = match[1];
        assert.ok(
          isAppSource(name, modern),
          'Only bound application source files may change: ' + name,
        );
        const file = regularFile(temp, name);
        const copy = path.join(cwd, name);
        mkdirSync(path.dirname(copy), { recursive: true });
        writeFileSync(copy, readFileSync(file), { flag: 'wx' });
        return name;
      });
    assert.ok(files.length, 'Empty patch');
    apply('--whitespace=nowarn');
    for (const name of files) {
      const content = readFileSync(regularFile(cwd, name));
      const file = regularFile(temp, name);
      assert.ok(
        !content.includes(0) && !content.equals(readFileSync(file)),
        'Expected changed text',
      );
      writeFileSync(file, content);
    }
    return files;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
