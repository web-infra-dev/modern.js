import {
  type HTMLAttributes,
  type ReactNode,
  Suspense,
  useEffect,
  useRef,
  useState,
} from 'react';

export type StageProps = HTMLAttributes<HTMLDivElement> & {
  /** 'initial' participates in ordinary SSR. Use a boolean for application readiness. */
  when: 'initial' | 'idle' | 'viewport' | 'interaction' | boolean;
  /** Reserve space in the same wrapper while waiting or suspending. */
  fallback?: ReactNode;
};

/**
 * Controls when children mount in the existing React tree. Use React.lazy for
 * a separate download. Interaction can advance an automatic stage, never an
 * explicit boolean condition.
 */
export function Stage({ when, fallback, children, ...props }: StageProps) {
  const host = useRef<HTMLDivElement>(null);
  const [started, setStarted] = useState(false);
  const automatic = typeof when !== 'boolean' && when !== 'initial';
  const ready = automatic ? started : Boolean(when);
  // Do not split an immediately available control from its owning component
  // during hydration. Updating a still-dehydrated Suspense boundary can make
  // React replace the field and discard its pre-hydration value and selection.
  const [deferred] = useState(() => !ready || fallback !== undefined);
  const content = deferred ? (
    <Suspense fallback={fallback}>{children}</Suspense>
  ) : (
    children
  );

  useEffect(() => {
    const node = host.current;
    if (!node || !automatic || started) {
      return;
    }
    const start = () => setStarted(true);
    if (
      window.__MODERN_ACTIONS_V1__?.activated(node) ||
      node.contains(document.activeElement)
    ) {
      start();
      return;
    }
    const events = ['pointerenter', 'pointerdown', 'focusin', 'click'];
    for (const event of events) {
      node.addEventListener(event, start);
    }
    let release: (() => void) | undefined;
    if (when === 'idle') {
      if (typeof window.requestIdleCallback === 'function') {
        const id = window.requestIdleCallback(start, { timeout: 2000 });
        release = () => window.cancelIdleCallback(id);
      } else {
        const id = setTimeout(start, 1);
        release = () => clearTimeout(id);
      }
    } else if (when === 'viewport') {
      if (typeof IntersectionObserver === 'function') {
        const observer = new IntersectionObserver(entries => {
          if (entries.some(entry => entry.isIntersecting)) {
            start();
          }
        });
        observer.observe(node);
        release = () => observer.disconnect();
      } else {
        start();
      }
    }
    return () => {
      release?.();
      for (const event of events) {
        node.removeEventListener(event, start);
      }
    };
  }, [automatic, started, when]);

  return (
    <div
      {...props}
      ref={host}
      data-modern-interaction={automatic && !started ? '' : undefined}
    >
      {ready ? content : fallback}
    </div>
  );
}
