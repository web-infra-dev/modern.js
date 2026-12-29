/** A client-rendered placeholder has no child to interact with yet. */
export type RenderTrigger =
  'immediate' | 'idle' | 'viewport' | 'manual' | boolean;
export type HydrationTrigger = RenderTrigger | 'interaction' | 'never';

// Without requestIdleCallback a timer per instance is typically batched by
// React into one large update. Let the browser present a frame between starts.
const waiting = new Set<() => void>();
let scheduled = false;

function scheduleFrame() {
  if (scheduled || !waiting.size) return;
  scheduled = true;
  const next = () => {
    scheduled = false;
    const [start] = waiting;
    if (start) {
      waiting.delete(start);
      scheduleFrame();
      start();
    }
  };
  if (typeof window.requestAnimationFrame === 'function' && !document.hidden) {
    window.requestAnimationFrame(next);
  } else {
    window.setTimeout(next, 16);
  }
}

export function schedule(
  trigger: HydrationTrigger,
  element: HTMLElement | null,
  start: (reason: string) => void,
) {
  if (
    trigger === false ||
    trigger === 'interaction' ||
    trigger === 'manual' ||
    trigger === 'never'
  ) {
    return;
  }
  if (trigger === 'idle') {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(
        deadline => start(deadline.didTimeout ? 'timeout' : 'idle'),
        { timeout: 2000 },
      );
      return () => window.cancelIdleCallback(id);
    }
    const run = () => start('timer');
    waiting.add(run);
    scheduleFrame();
    return () => {
      waiting.delete(run);
    };
  }
  if (
    trigger === 'viewport' &&
    element &&
    typeof IntersectionObserver === 'function'
  ) {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start('viewport');
    });
    observer.observe(element);
    return () => observer.disconnect();
  }
  start(
    trigger === true || trigger === 'immediate' ? 'condition' : 'unsupported',
  );
}

export function markStage(
  phase: 'hydrate' | 'render',
  reason: string,
  id?: string,
) {
  window.performance?.mark?.('modern:stage:' + phase, {
    detail: { id, reason },
  });
}
