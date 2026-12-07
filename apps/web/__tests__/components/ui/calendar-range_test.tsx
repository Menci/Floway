import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { CalendarRange } from '../../../src/components/ui/calendar-range';
import {
  CALENDAR_DRILL_IN_MS,
  CALENDAR_DRILL_OUT_MS,
  CALENDAR_DRILL_SCALE_DOWN,
  CALENDAR_DRILL_SCALE_UP,
  RANGE_CONTENT_SIZE,
} from '../../../src/winui/calendar-range';
import {
  CONTROL_FAST_ANIMATION_MS,
  CONTROL_FAST_OUT_SLOW_IN_EASING,
  CONTROL_NORMAL_ANIMATION_MS,
} from '../../../src/winui/motion';
import { renderInApp } from '../../render';

interface RecordedAnimation {
  cancelled: boolean;
  cancel: () => void;
  finish: () => void;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  startTime: CSSNumberish | null;
  target: Element;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
}

const mockReducedMotion = (reduced: boolean) => {
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: reduced && query === '(prefers-reduced-motion: reduce)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => true,
  } as MediaQueryList));
};

const stubWebAnimations = (timelineNow: number) => {
  const recorded: RecordedAnimation[] = [];
  const originalTimeline = Object.getOwnPropertyDescriptor(document, 'timeline');
  Object.defineProperty(document, 'timeline', {
    configurable: true,
    value: { currentTime: timelineNow },
  });
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true,
    value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
      const listeners = new Map<string, EventListenerOrEventListenerObject[]>();
      const animation: RecordedAnimation = {
        target: this,
        keyframes,
        options,
        startTime: null,
        cancelled: false,
        cancel() { animation.cancelled = true; },
        addEventListener(type, listener) {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        },
        finish() {
          for (const listener of listeners.get('finish') ?? []) {
            if (typeof listener === 'function') listener(new Event('finish'));
            else listener.handleEvent(new Event('finish'));
          }
        },
      };
      recorded.push(animation);
      return animation as unknown as Animation;
    },
    writable: true,
  });
  return {
    recorded,
    restore() {
      Reflect.deleteProperty(Element.prototype, 'animate');
      if (originalTimeline) Object.defineProperty(document, 'timeline', originalTimeline);
      else Reflect.deleteProperty(document, 'timeline');
    },
  };
};

beforeEach(() => {
  mockReducedMotion(true);
});
afterEach(() => vi.restoreAllMocks());

const renderCalendar = (displayDate: string) => {
  const change = vi.fn();
  renderInApp(<CalendarRange autoFocus displayDate={displayDate} onChange={change} value={{ start: null, end: null }} />);
  return change;
};
const focusedDate = () => (document.activeElement as HTMLElement).dataset.date;
const focusKey = (key: string, ctrlKey = false) => fireEvent.keyDown(document.activeElement!, { key, ctrlKey });

test('keyboard navigation clamps to the minimum date instead of displaying an empty month', () => {
  renderCalendar('1920-01-05');
  focusKey('ArrowUp');
  expect(focusedDate()).toBe('1920-01-01');
  focusKey('PageUp');
  expect(focusedDate()).toBe('1920-01-01');
  expect(screen.getByRole('button', { name: 'January 1920, choose a month' })).toBeTruthy();
});

test('pagination runs a synchronized 2-keyframe WinUI slide without fading the header', () => {
  mockReducedMotion(false);
  const stub = stubWebAnimations(420);
  try {
    renderCalendar('2026-06-10');
    fireEvent.click(screen.getByRole('button', { name: 'Next month' }));

    expect(stub.recorded).toHaveLength(2);
    const [outgoing, incoming] = stub.recorded as [RecordedAnimation, RecordedAnimation];
    expect(outgoing.target.classList.contains('floway-range-snapshot')).toBe(true);
    expect(outgoing.keyframes).toEqual([
      { transform: 'translateX(0px)' },
      { transform: `translateX(${-RANGE_CONTENT_SIZE}px)` },
    ]);
    expect(outgoing.options).toEqual({
      duration: CONTROL_NORMAL_ANIMATION_MS,
      easing: CONTROL_FAST_OUT_SLOW_IN_EASING,
      fill: 'forwards',
    });
    expect(incoming.keyframes).toEqual([
      { transform: `translateX(${RANGE_CONTENT_SIZE}px)` },
      { transform: 'translateX(0px)' },
    ]);
    expect(incoming.options).toEqual({
      duration: CONTROL_NORMAL_ANIMATION_MS,
      easing: CONTROL_FAST_OUT_SLOW_IN_EASING,
      fill: 'none',
    });
    expect(outgoing.startTime).toBe(420);
    expect(incoming.startTime).toBe(420);

    outgoing.finish();
    expect(document.querySelectorAll('.floway-range-snapshot')).toHaveLength(0);
  } finally {
    stub.restore();
  }
});

test('display-mode drill runs synchronized WinUI CalendarView cross-zoom and header fade, cancelling on interrupt', () => {
  mockReducedMotion(false);
  const stub = stubWebAnimations(900);
  try {
    renderCalendar('2026-06-10');
    fireEvent.click(screen.getByRole('button', { name: 'June 2026, choose a month' }));

    expect(stub.recorded).toHaveLength(3);
    const [outgoing, incoming, header] = stub.recorded as [RecordedAnimation, RecordedAnimation, RecordedAnimation];
    expect(outgoing.keyframes).toEqual([
      { opacity: 1, transform: 'scale(1)' },
      { opacity: 0, transform: `scale(${CALENDAR_DRILL_SCALE_DOWN})` },
    ]);
    expect(outgoing.options).toEqual({
      duration: CALENDAR_DRILL_OUT_MS,
      easing: CONTROL_FAST_OUT_SLOW_IN_EASING,
      fill: 'forwards',
    });
    expect(incoming.keyframes).toEqual([
      { opacity: 0, transform: `scale(${CALENDAR_DRILL_SCALE_UP})` },
      { opacity: 1, transform: 'scale(1)' },
    ]);
    expect(incoming.options).toEqual({
      duration: CALENDAR_DRILL_IN_MS,
      delay: CALENDAR_DRILL_OUT_MS,
      easing: CONTROL_FAST_OUT_SLOW_IN_EASING,
      fill: 'backwards',
    });
    expect(header.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(header.options).toEqual({
      duration: CONTROL_FAST_ANIMATION_MS,
      easing: 'linear',
      fill: 'none',
    });
    expect(outgoing.startTime).toBe(900);
    expect(incoming.startTime).toBe(900);
    expect(header.startTime).toBe(900);

    // Interrupting mid-drill cancels the active batch and replaces the snapshot cleanly.
    fireEvent.click(screen.getByRole('button', { name: '2026, choose a year' }));
    expect(outgoing.cancelled).toBe(true);
    expect(incoming.cancelled).toBe(true);
    expect(header.cancelled).toBe(true);
    expect(document.querySelectorAll('.floway-range-snapshot')).toHaveLength(1);
  } finally {
    stub.restore();
  }
});
