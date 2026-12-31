import { installActions } from '../../core/progressive/actions';

let code: string | undefined;

export function earlyActionScript(nonce?: string): string {
  if (!code) {
    const { minifySync } = require('@swc/core') as typeof import('@swc/core');
    code = minifySync(`(${installActions.toString()})(true);`, {
      mangle: true,
      compress: true,
    }).code;
  }
  const attr = nonce
    ? ` nonce="${nonce.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`
    : '';
  return `<script${attr}>${code.replace(/<\/script/gi, '<\\/script')}</script>`;
}
