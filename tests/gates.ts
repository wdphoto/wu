/** Pause at a known point rather than guessing how long an operation takes. */
export function barrier() {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    started: started.promise,
    pause() {
      started.resolve();
      return released.promise;
    },
    release: released.resolve,
  };
}
