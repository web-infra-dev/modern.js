/** A client-rendered placeholder has no child to interact with yet. */
export type RenderTrigger = 'idle' | 'viewport' | boolean;
export type HydrationTrigger = RenderTrigger | 'interaction';

export function schedule(
  trigger: HydrationTrigger,
  element: HTMLElement | null,
  start: (reason: string) => void,
) {
  if (trigger === false || trigger === 'interaction') return;
  if (trigger === 'idle') {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(
        deadline => start(deadline.didTimeout ? 'timeout' : 'idle'),
        { timeout: 2000 },
      );
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(() => start('timer'), 1);
    return () => window.clearTimeout(id);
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
  start(trigger === true ? 'condition' : 'unsupported');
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
