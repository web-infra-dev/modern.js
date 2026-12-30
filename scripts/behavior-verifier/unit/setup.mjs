import { appendFileSync } from 'node:fs';
import { recordHitKey } from '../core/mutation-runtime.mjs';

const seen = new Set();
globalThis[Symbol.for(recordHitKey)] = (id = 'hit') => {
  if (id !== 'hit' && seen.has(id)) return;
  seen.add(id);
  appendFileSync(process.env.UNIT_VERIFIER_HITS, id + '\n');
};
