import React from 'react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  type RenderTrigger,
  markStage,
  schedule,
} from '../../../progressive/schedule';

export const NoSSR = (
  props?: React.PropsWithChildren<{
    /** Optional wrapper element tag to keep structure consistent across SSR and CSR. */
    as?: keyof HTMLElementTagNameMap;
    fallback?: ReactElement | string;
    /** Delay the first client mount. Omit for the original mount behavior. */
    renderOn?: RenderTrigger;
  }>,
): ReactElement | null => {
  const { as, children, fallback = null, renderOn } = props || {};
  const [isMounted, setMounted] = useState(false);
  const marker = useRef<HTMLTemplateElement>(null);
  useEffect(() => {
    if (isMounted) return;
    if (renderOn === undefined) {
      setMounted(true);
      return;
    }
    let disposed = false;
    const cancel = schedule(renderOn, marker.current, reason => {
      if (disposed) return;
      disposed = true;
      markStage('render', reason);
      setMounted(true);
    });
    return () => {
      disposed = true;
      cancel?.();
    };
  }, [isMounted, renderOn]);

  const wrap = (content: React.ReactNode): ReactElement =>
    as
      ? React.createElement(as, null, content)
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
