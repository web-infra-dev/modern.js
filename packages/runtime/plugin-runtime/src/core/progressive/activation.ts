// React may stop an event at its root while a Suspense boundary is dehydrated.
// Capture gestures independently of the optional action recorder.
const events = ['pointerdown', 'focusin', 'click', 'keydown'];
const pending = new WeakSet<Element>();
const listeners = new WeakMap<EventTarget, () => void>();
const counts = new WeakMap<Document, number>();

function capture(event: Event) {
  // Walk down from this application's outermost waiting boundary. Include
  // nested boundaries that don't yet have a ref, but never a sibling.
  let inside = false;
  const path = event.composedPath();
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i];
    const wake = listeners.get(node);
    if (wake || (node === event.currentTarget && node instanceof Element)) {
      inside = true;
    }
    if (
      inside &&
      node instanceof Element &&
      node.hasAttribute('data-modern-interaction')
    ) {
      pending.add(node);
      wake?.();
    }
  }
}

// Only the streaming root listens directly, before React attaches its handlers.
// Once it commits, pending stages share one capture listener per document.
export function listen(element: HTMLElement, wake?: () => void) {
  const doc = element.ownerDocument;
  const target = wake ? doc : element;
  const count = wake ? (counts.get(doc) ?? 0) : 0;
  if (!count) {
    try {
      for (const event of events) target.addEventListener(event, capture, true);
    } catch {
      for (const event of events)
        target.removeEventListener(event, capture, true);
      return;
    }
  }
  if (wake) {
    counts.set(doc, count + 1);
    listeners.set(element, wake);
  }
  return () => {
    if (wake) {
      if (!listeners.delete(element)) return;
      const remaining = (counts.get(doc) ?? 1) - 1;
      counts.set(doc, remaining);
      if (remaining) return;
    }
    for (const event of events)
      target.removeEventListener(event, capture, true);
  };
}

export function interacted(element: HTMLElement) {
  return (
    pending.has(element) ||
    window.__MODERN_ACTIONS_V1__?.activated(element) ||
    element.contains(element.ownerDocument.activeElement)
  );
}
