import React from 'react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import {
  type RenderTrigger,
  markStage,
  schedule,
} from '../../../progressive/schedule';

export const NoSSR = (
  props?: React.PropsWithChildren<{
    fallback?: ReactElement | string;
    /** Delay the first client mount. Omit for the original mount behavior. */
    renderOn?: RenderTrigger;
  }>,
): ReactElement | null => {
  const { children, fallback = null, renderOn } = props || {};
  const [isMounted, setMounted] = useState(false);
  const marker = useRef<HTMLSpanElement>(null);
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

  if (!isMounted && renderOn === 'viewport') {
    // Observe the position of an empty region without reserving extra space.
    return React.createElement(
      React.Fragment,
      null,
      React.createElement('span', {
        ref: marker,
        'aria-hidden': true,
        style: {
          position: 'absolute',
          width: 1,
          height: 1,
          pointerEvents: 'none',
        },
      }),
      fallback,
    );
  }
  return React.createElement(
    React.Fragment,
    null,
    isMounted ? children : fallback,
  );
};
