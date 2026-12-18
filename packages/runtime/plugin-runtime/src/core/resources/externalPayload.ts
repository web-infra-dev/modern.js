import { getCrossOrigin } from './link';
import type { RuntimeStageConfig } from './types';

const EXTERNAL_PAYLOAD_TIMEOUT_MS = 30000;
const DISCARDED_PAYLOAD_ATTRIBUTE = 'data-resource-stages-discarded';

/** The running script is a payload that was given up on: ignore its lists. */
export const isDiscardedPayload = () =>
  Boolean(document.currentScript?.hasAttribute(DISCARDED_PAYLOAD_ATTRIBUTE));

/**
 * Load a payload that was too large for the HTML. It is a script that pushes
 * its lists to the global. `onSettled` is called once: when the script ran,
 * failed, or took too long (its lists are then ignored if it runs later).
 */
export const loadExternalPayload = (
  src: string,
  config: RuntimeStageConfig,
  nonce: string | undefined,
  onSettled: () => void,
) => {
  const script = document.createElement('script');
  script.src = src;
  script.async = true;
  const crossOrigin = getCrossOrigin(src, config);
  if (crossOrigin) {
    script.crossOrigin = crossOrigin;
  }
  if (nonce) {
    script.nonce = nonce;
  }
  (script as HTMLScriptElement & { fetchPriority?: string }).fetchPriority =
    'low';
  const finish = () => {
    clearTimeout(timer);
    script.onload = script.onerror = null;
    onSettled();
  };
  const timer = setTimeout(() => {
    script.setAttribute(DISCARDED_PAYLOAD_ATTRIBUTE, '');
    script.remove();
    finish();
  }, EXTERNAL_PAYLOAD_TIMEOUT_MS);
  script.onload = finish;
  script.onerror = finish;
  document.head.appendChild(script);
};
