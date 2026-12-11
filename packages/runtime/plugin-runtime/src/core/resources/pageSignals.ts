const DEFAULT_IDLE_QUIET_MS = 2000;
/** Upper bound after `load`, for pages that never stop requesting. */
const IDLE_MAX_WAIT_MS = 10000;

export const now = () =>
  typeof performance !== 'undefined' ? Math.round(performance.now()) : 0;

/** `visible`: the first contentful paint. */
export const watchFirstPaint = (onPaint: () => void) => {
  try {
    const observer = new PerformanceObserver(list => {
      if (
        list.getEntries().some(entry => entry.name === 'first-contentful-paint')
      ) {
        observer.disconnect();
        onPaint();
      }
    });
    observer.observe({ type: 'paint', buffered: true });
  } catch {
    // No paint timing: treat the first frame after the DOM is ready as paint.
    const afterFrame = () =>
      requestAnimationFrame(() => setTimeout(onPaint, 0));
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', afterFrame, {
        once: true,
      });
    } else {
      afterFrame();
    }
  }
};

/** `idle`: after `load`, once no new resource request starts for a while. */
export const watchIdle = (
  onIdle: () => void,
  quiet = DEFAULT_IDLE_QUIET_MS,
) => {
  const start = () => {
    const loadTime = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let observer: PerformanceObserver | undefined;
    const fire = () => {
      observer?.disconnect();
      if (timer) clearTimeout(timer);
      onIdle();
    };
    const reset = () => {
      if (timer) clearTimeout(timer);
      const left = loadTime + IDLE_MAX_WAIT_MS - now();
      if (left <= 0) {
        fire();
        return;
      }
      // Never later than the upper bound after `load`.
      timer = setTimeout(fire, Math.min(quiet, left));
    };
    try {
      observer = new PerformanceObserver(list => {
        // Our own prefetches are not activity of the page.
        if (
          list
            .getEntries()
            .some(
              entry =>
                (entry as PerformanceResourceTiming).initiatorType !== 'link',
            )
        ) {
          reset();
        }
      });
      observer.observe({ type: 'resource' });
    } catch {
      // Without resource timing, wait the quiet window once.
    }
    reset();
  };
  if (document.readyState === 'complete') {
    start();
  } else {
    window.addEventListener('load', start, { once: true });
  }
};

/** The user asked to save data, or the connection is 2G. */
export const isSavingData = () => {
  const connection = (
    navigator as Navigator & {
      connection?: { saveData?: boolean; effectiveType?: string };
    }
  ).connection;
  return Boolean(
    connection &&
    (connection.saveData ||
      connection.effectiveType === '2g' ||
      connection.effectiveType === 'slow-2g'),
  );
};
