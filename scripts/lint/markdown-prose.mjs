import { lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { git } from '../check-dependencies/git-index.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Load the same parser and GFM extension as the docs site, from the package
// that declares them. Do not rely on hoisting or a .pnpm store layout.
const docs = createRequire(
  new URL('../../packages/document/package.json', import.meta.url),
);
const rspress = createRequire(docs.resolve('@rspress/core/package.json'));
const { createProcessor } = rspress('@mdx-js/mdx');
const remarkPlugins = [rspress('remark-gfm').default];
const markdown = createProcessor({ format: 'md', remarkPlugins });
const mdx = createProcessor({ format: 'mdx', remarkPlugins });
const codeTags = new Set(['code', 'pre', 'kbd', 'samp', 'script', 'style']);

function checkProse(path, source, touched) {
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  source = source.replaceAll('\r\n', '\n');
  const includes = line => !touched || touched.has(line);
  if (
    !source.split('\n').some((text, i) => includes(i + 1) && text.includes(';'))
  )
    return;
  // Front matter is metadata. Keep offsets and line numbers in the original file.
  const body = source.replace(
    /^---[ \t]*\n[\s\S]*?(?<=\n)(?:---|\.\.\.)[ \t]*(?:\n|$)/,
    match => match.replace(/[^\n]/g, ' '),
  );
  const parser = /\.mdx$/i.test(path) ? mdx : markdown;
  let tree;
  try {
    tree = parser.parse(body);
  } catch (error) {
    throw new Error(`${path}:${error}`);
  }

  function visit(node) {
    const { start, end } = node.position;
    // Autolinks (including bare GFM URLs) have text children too. Explicit
    // Markdown link labels, on the other hand, can contain ordinary prose.
    if (node.type === 'link' && body[start.offset] !== '[') return;
    if (codeTags.has(node.name?.toLowerCase())) return;
    if (node.type === 'text') {
      const lines = body.slice(start.offset, end.offset).split('\n');
      for (const [i, text] of lines.entries()) {
        const line = start.line + i;
        if (!includes(line)) continue;
        // Work on source, not decoded text: &amp; and &#59; are not punctuation.
        // A URL may also occur inside a link label, where GFM won't nest links.
        for (const match of text.matchAll(
          /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);|\b(?:[a-z][a-z\d+.-]*:\/\/|(?:data|mailto|tel|urn):|www\.)[^\s<>]+|;/gi,
        )) {
          if (match[0] !== ';') continue;
          const column = (i === 0 ? start.column : 1) + match.index;
          console.error(
            `${path}:${line}:${column}: Avoid an ASCII semicolon in prose. Use a full stop, a list or ； instead.`,
          );
          process.exitCode = 1;
        }
      }
    }
    // Unlike MDX elements, inline HTML tags in Markdown are sibling nodes.
    let codeTag;
    for (const child of node.children ?? []) {
      if (child.type === 'html') {
        // Block HTML is a single opaque node, not an opening inline tag.
        if (['root', 'blockquote', 'listItem'].includes(node.type)) continue;
        const tag = child.value.match(/^<(\/?)([\w-]+)(?=[\s/>])/);
        const name = tag?.[2].toLowerCase();
        if (codeTags.has(name) && !child.value.endsWith('/>')) {
          if (!tag[1] && !codeTag) codeTag = name;
          else if (tag[1] && codeTag === name) codeTag = undefined;
        }
      } else if (!codeTag) visit(child);
    }
  }
  visit(tree);
}

const pathspecs = [':(icase)*.md', ':(icase)*.mdx'];
const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];
const treeId = async ref =>
  (
    await git(root, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref}^{tree}`,
    ])
  ).trim();

async function checkChanges({ base, head, staged }) {
  if (staged && (base !== undefined || head !== undefined))
    throw new Error('--staged cannot be combined with --base or --head.');
  if (head !== undefined && base === undefined)
    throw new Error('--head requires --base.');
  const fromGit = staged || base !== undefined;
  const revisions = [await treeId(base ?? 'HEAD')];
  if (base !== undefined) revisions.push(await treeId(head ?? 'HEAD'));
  const changes = (
    await git(root, [
      ...diff,
      '--raw',
      '-z',
      '--no-abbrev',
      '--find-renames',
      '--diff-filter=AMRT',
      ...(staged ? ['--cached', '--ita-invisible-in-index'] : []),
      ...revisions,
      '--',
      ...pathspecs,
    ])
  ).split('\0');
  for (let i = 0; changes[i];) {
    const [oldMode, newMode, before, after, status] = changes[i++]
      .slice(1)
      .split(' ');
    if (status.startsWith('R')) i++; // old path
    const path = changes[i++];
    if (!newMode.startsWith('100') || status === 'R100') continue;
    let touched;
    if (oldMode.startsWith('100')) {
      // Compare the actual blobs, even for renames and partially staged files.
      const target = fromGit ? [after] : ['--', path];
      const patch = await git(root, [
        '--literal-pathspecs',
        ...diff,
        '--unified=0',
        '--inter-hunk-context=0',
        before,
        ...target,
      ]);
      touched = new Set();
      for (const hunk of patch.matchAll(
        /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm,
      )) {
        for (let n = 0; n < Number(hunk[2] ?? 1); n++)
          touched.add(Number(hunk[1]) + n);
      }
      if (!touched.size) continue;
    }
    const source = fromGit
      ? await git(root, ['cat-file', 'blob', after])
      : await readFile(join(root, path), 'utf8');
    checkProse(path, source, touched);
  }
  if (!fromGit) {
    const others = await git(root, [
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...pathspecs,
    ]);
    for (const path of others.split('\0').filter(Boolean)) {
      if ((await lstat(join(root, path))).isFile())
        checkProse(path, await readFile(join(root, path), 'utf8'));
    }
  }
}

try {
  const { values } = parseArgs({
    options: {
      staged: { type: 'boolean' },
      base: { type: 'string' },
      head: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help)
    console.log(
      'Usage: pnpm lint:md-prose [--staged | --base REV [--head REV]]\nBy default check tracked worktree changes since HEAD and non-ignored untracked Markdown files.',
    );
  else await checkChanges(values);
} catch (error) {
  console.error(error.toString());
  process.exitCode = 1;
}
