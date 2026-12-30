import { expect, test, vi } from 'vitest';

import { holdLayoutReaders, whenLayoutRests } from '../src/layout-motion';

const motion = () => {
  let finish = () => {};
  holdLayoutReaders(new Promise<void>(resolve => { finish = resolve; }));
  return async () => {
    finish();
    await new Promise(resolve => setTimeout(resolve));
  };
};

test('runs at once while nothing moves', () => {
  const run = vi.fn();
  whenLayoutRests(run);
  expect(run).toHaveBeenCalledTimes(1);
});

test('waits for the motion under way and runs once', async () => {
  const finish = motion();
  const run = vi.fn();
  whenLayoutRests(run);
  expect(run).not.toHaveBeenCalled();
  await finish();
  expect(run).toHaveBeenCalledTimes(1);
});

test('waits for the motion that took over from the one it waited for', async () => {
  const finishFirst = motion();
  const run = vi.fn();
  whenLayoutRests(run);
  const finishSecond = motion();
  await finishFirst();
  expect(run).not.toHaveBeenCalled();
  await finishSecond();
  expect(run).toHaveBeenCalledTimes(1);
});

test('does not run once dropped', async () => {
  const finish = motion();
  const run = vi.fn();
  whenLayoutRests(run)();
  await finish();
  expect(run).not.toHaveBeenCalled();
});
