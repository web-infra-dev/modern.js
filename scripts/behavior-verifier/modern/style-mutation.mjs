import assert from 'node:assert/strict';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { traverse } from '@babel/core';
import { parse } from './static-rules.mjs';

const sourceFile = /^src\/(?:[\w-]+\/)*[\w-]+\.[jt]sx?$/;
const offFile = ({ control, modern }) =>
  control.file ?? modern.configFile ?? 'modern.config.ts';
function allowedTarget(modern, name, allowed) {
  return (
    typeof name === 'string' &&
    allowed.test(name) &&
    !name
      .split('/')
      .some(p => ['node_modules', 'tests', 'test', '__tests__'].includes(p)) &&
    path.resolve(modern.appDir, name) !== path.resolve(modern.testFile)
  );
}
function regularFile(app, name) {
  const file = path.join(realpathSync(app), name);
  assert.ok(
    realpathSync(file) === file && statSync(file).isFile(),
    'Style probes require a regular file without symlinks',
  );
  return file;
}
export function checkStyleControlTarget(app, binding) {
  const name = offFile(binding);
  assert.ok(
    allowedTarget(binding.modern, name, sourceFile) ||
      allowedTarget(
        binding.modern,
        name,
        /^(?:postcss|tailwind|modern)\.config\.[cm]?[jt]s$/,
      ),
    'Style OFF target must be an app source or configuration file',
  );
  return regularFile(app, name);
}

// This is deliberately not a second configReplace. Only one static class token
// in app source may change. Plugin registration and the test stay untouched.
export function validateStyleMutation({ styleMutation: m, modern, control }) {
  assert.ok(
    m && Object.keys(m).sort().join() === 'assertion,file,from,to',
    'Expected styleMutation {file, from, to, assertion}',
  );
  assert.ok(
    ['configReplace', 'removeFile'].includes(control.type),
    'styleMutation requires an independent OFF control',
  );
  assert.ok(
    allowedTarget(modern, m.file, sourceFile),
    'styleMutation.file must be a source file under src/',
  );
  const token = /^[\w#[\].:%/-]+$/;
  assert.ok(
    [m.from, m.to].every(v => typeof v === 'string' && token.test(v)) &&
      m.from !== m.to,
    'Expected two different nonempty static style tokens',
  );
  assert.ok(
    typeof m.assertion === 'string' &&
      m.assertion.trim() === m.assertion &&
      m.assertion &&
      !/[\r\n]/.test(m.assertion),
    'Expected a literal assertion label',
  );
}

export function planStyleMutation(app, { modern, control, styleMutation: m }) {
  assert.ok(allowedTarget(modern, m.file, sourceFile), 'Invalid style target');
  const file = regularFile(app, m.file);
  const source = readFileSync(file, 'utf8');
  const matches = [];
  function scan(start, end) {
    for (const token of source.slice(start, end).matchAll(/\S+/g)) {
      if (token[0] === m.from) matches.push(start + token.index);
    }
  }
  traverse(parse(source), {
    JSXAttribute({ node: { name, value } }) {
      if (name.name === 'className' && value?.type === 'StringLiteral')
        scan(value.start + 1, value.end - 1);
    },
    TaggedTemplateExpression({ node: { tag, quasi }, scope }) {
      const id =
        tag.type === 'MemberExpression' && !tag.computed ? tag.object : tag;
      const imported =
        id.type === 'Identifier' && scope.getBinding(id.name)?.path;
      if (
        !quasi.expressions.length &&
        imported?.isImportDefaultSpecifier?.() &&
        imported.parent.source.value === 'twin.macro'
      ) {
        scan(quasi.start + 1, quasi.end - 1);
      }
    },
  });
  assert.equal(
    matches.length,
    1,
    `Expected one static style token ${m.from} in ${m.file}, found ${matches.length}`,
  );
  const start = matches[0];
  const changed =
    source.slice(0, start) + m.to + source.slice(start + m.from.length);
  if (
    control.type === 'configReplace' &&
    path.resolve(
      app,
      control.file ?? modern.configFile ?? 'modern.config.ts',
    ) === path.resolve(app, m.file)
  ) {
    assert.notEqual(
      changed,
      source.replace(control.from, () => control.to),
      'styleMutation must differ from the OFF control',
    );
  }
  return { file, changed };
}
