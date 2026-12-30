import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { applyBaseConfig } from '../../../../utils/applyBaseConfig';

const output = { distPath: { root: 'dist/handbook' } };

async function readSiteTitle(): Promise<string> {
  const manifest = await readFile(path.join(__dirname, 'package.json'), 'utf8');
  return JSON.parse(manifest).displayName;
}

export default async () =>
  applyBaseConfig({ output, html: { title: await readSiteTitle() } });
