/**
 * Run a task repeatedly, one at a time. It runs again after `gapMs` while it reports more
 * work, and otherwise after the interval. The returned function stops it and waits for the current run.
 */
export function startLoop(
  task: () => boolean | Promise<boolean>,
  intervalMs: number,
  onError: (err: unknown) => void,
  gapMs = 0,
): () => Promise<void> {
  let stopped = false;
  let wake: (() => void) | undefined;

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const running = (async () => {
    while (!stopped) {
      let more = false;
      try {
        more = await task();
      } catch (err) {
        onError(err);
      }
      if (!stopped) {
        await pause(more ? gapMs : intervalMs);
      }
    }
  })();

  return () => {
    stopped = true;
    wake?.();
    return running;
  };
}
