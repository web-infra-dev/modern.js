const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const loader = () => ({
  // misses `ssr.deferredDataTimeout`: the browser loads it
  slow: wait(400).then(() => 'slow loaded'),
});
