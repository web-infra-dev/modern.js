import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { extract } from './extract.mjs';
import { diff } from './diff.mjs';
import { card, line } from './card.mjs';
const [command, ...args] = process.argv.slice(2);
const { values } = parseArgs({
  args,
  options: {
    base: { type: 'string' },
    head: { type: 'string' },
    out: { type: 'string' },
    packages: { type: 'string' },
    ref: { type: 'string' },
    json: { type: 'boolean' },
    markdown: { type: 'boolean' },
    'lock-changed': { type: 'boolean' },
    'from-source': { type: 'boolean' },
  },
});
const packages = values.packages?.split(',');
const options = {
  ref: values.ref,
  fromSource: values['from-source'],
  packages,
};
const load = async path => JSON.parse(await readFile(path, 'utf8'));
if (command === 'snapshot')
  await writeFile(values.out, JSON.stringify(await extract(options)) + '\n');
else if (command === 'diff' || command === 'check') {
  const result = diff(
    await load(values.base),
    command === 'diff' ? await load(values.head) : await extract(options),
    { lockChanged: values['lock-changed'], packages },
  );
  const output = values.json
    ? JSON.stringify(result)
    : values.markdown
      ? card(result)
      : result.breaking.map(line).join('\n');
  if (output) console.log(output);
} else throw new Error('Usage: cli.mjs snapshot|diff|check [options]');
