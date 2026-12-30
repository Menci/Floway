let motion: Promise<unknown> | null = null;

/**
 * Says that boxes are on their way to where the layout has already put them,
 * until `finished` resolves. What would draw itself anew for its new size waits
 * for that with `whenLayoutRests`, so that it draws once and does not take the
 * main thread from the motion.
 */
export const holdLayoutReaders = (finished: Promise<unknown>): void => {
  motion = finished;
  void finished.then(() => {
    if (motion === finished) motion = null;
  });
};

/** Runs `run` at once, or after the motion under way. Returns a way to drop it. */
export const whenLayoutRests = (run: () => void): (() => void) => {
  let dropped = false;
  const attempt = () => {
    if (dropped) return;
    // Another motion may have started while this one was waited for.
    if (motion) void motion.then(attempt);
    else run();
  };
  attempt();
  return () => {
    dropped = true;
  };
};
