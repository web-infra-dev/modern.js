import React from 'react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { registerStageBoundary } from '../../../progressive/registry';
import {
  type RenderTrigger,
  markStage,
  schedule,
} from '../../../progressive/schedule';

export type NoSSRProps = React.PropsWithChildren<{
  /** Optional wrapper element tag to keep structure consistent across SSR and CSR. */
  as?: keyof HTMLElementTagNameMap;
  /** Optional boundary name for imperative `activateStage(name)` wakeup. */
  name?: string;
  /** Fallback timeout (ms) after which a pending client-only boundary mounts anyway. Ignored when `renderOn` is `false`. */
  timeout?: number;
  fallback?: ReactElement | string | null;
  /** Delay the first client mount. Omit for the original mount behavior. */
  renderOn?: RenderTrigger;
}>;

export const NoSSR = (props?: NoSSRProps): ReactElement | null => {
  const {
    as,
    name,
    timeout,
    children,
    fallback = null,
    renderOn,
  } = props || {};
  const [isMounted, setMounted] = useState(false);
  const marker = useRef<HTMLTemplateElement>(null);

  useEffect(() => {
    if (isMounted) return;
    const when = renderOn === 'immediate' ? true : renderOn;
    if (when === undefined || when === true) {
      setMounted(true);
      return;
    }

    let disposed = false;
    let cancel: (() => void) | undefined;
    let unregister: (() => void) | undefined;
    let timer: number | undefined;

    const cleanup = () => {
      disposed = true;
      cancel?.();
      unregister?.();
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    const start = (reason: string) => {
      if (disposed) return;
      cleanup();
      markStage('render', reason, name);
      setMounted(true);
    };

    const allowGlobalWake = when !== false;
    unregister = registerStageBoundary(name, start, { allowGlobalWake });
    if (disposed) {
      return cleanup;
    }

    if (when === false) {
      return cleanup;
    }

    cancel = schedule(when, marker.current, start);

    if (
      typeof timeout === 'number' &&
      Number.isFinite(timeout) &&
      timeout >= 0 &&
      !disposed
    ) {
      timer = window.setTimeout(() => start('timeout'), timeout);
    }

    return cleanup;
  }, [isMounted, name, renderOn, timeout]);

  const wrap = (content: React.ReactNode): ReactElement =>
    as
      ? React.createElement(
          as,
          name ? { 'data-modern-stage': name } : null,
          content,
        )
      : React.createElement(React.Fragment, null, content);

  if (!isMounted && renderOn === 'viewport') {
    // A template is valid even inside tbody. Give the empty marker a box to observe.
    return wrap(
      React.createElement(
        React.Fragment,
        null,
        React.createElement('template', {
          ref: marker,
          'aria-hidden': true,
          style: {
            display: 'block',
            position: 'absolute',
            width: 1,
            height: 1,
            pointerEvents: 'none',
          },
        }),
        fallback,
      ),
    );
  }
  return wrap(isMounted ? children : fallback);
};
