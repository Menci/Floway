import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TruncationTooltip } from '../src/truncation-tooltip';
import { advance, settle } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

// happy-dom lays nothing out, so both measurements come from the element under
// test: a trigger declares the box it was given and the text it painted into
// it, which is exactly what a browser reports through these two properties.
const stubTextMetrics = (): void => {
  const originals = (['clientWidth', 'scrollWidth'] as const)
    .map(property => [property, Object.getOwnPropertyDescriptor(HTMLElement.prototype, property)] as const);

  beforeEach(() => {
    for (const [property] of originals) {
      Object.defineProperty(HTMLElement.prototype, property, {
        configurable: true,
        get(this: HTMLElement) { return Number(this.dataset[property] ?? 0); },
      });
    }
  });

  afterEach(() => {
    for (const [property, descriptor] of originals) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, property, descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, property);
    }
  });
};

const Trigger = ({ clientWidth, content, scrollWidth, text }: {
  clientWidth: number;
  content: string;
  scrollWidth: number;
  text?: string;
}) => (
  <TruncationTooltip content={content} relationship="label">
    {measureRef => (
      <span className="winui-focus-rect" data-client-width={clientWidth} data-scroll-width={scrollWidth} ref={measureRef} tabIndex={0}>
        {text ?? content}
      </span>
    )}
  </TruncationTooltip>
);

// Fluent opens on a delay it owns, so a hover is the pointer plus that delay.
const hover = async (trigger: HTMLElement) => {
  fireEvent.pointerEnter(trigger);
  await advance(1000);
};

describe('a tooltip restoring text its trigger cannot show', () => {
  stubTextMetrics();

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  // A one-pixel overflow is the margin the measurement keeps for an engine that
  // rounds the two box properties in opposite directions.
  it('stays away from a label the trigger shows in full', async () => {
    renderInApp(<Trigger clientWidth={120} content="Copilot" scrollWidth={121} />);
    await settle();

    await hover(screen.getByText('Copilot'));

    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('re-measures when the text changes without the box changing', async () => {
    const view = renderInApp(<Trigger clientWidth={120} content="Copilot" scrollWidth={120} />);
    await settle();

    view.rerender(<Trigger clientWidth={120} content="Claude Code on a long account" scrollWidth={420} />);
    await settle();
    await hover(screen.getByText('Claude Code on a long account'));

    expect(screen.getByRole('tooltip').textContent).toBe('Claude Code on a long account');
  });

  it('attaches observers only while open and auto-closes when the trigger fits', async () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean }> = [];
    class SpyResizeObserver {
      private readonly record: { callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean };
      constructor(callback: ResizeObserverCallback) {
        this.record = { callback, targets: [], disconnected: false };
        observers.push(this.record);
      }
      observe(target: Element) { this.record.targets.push(target); }
      unobserve() {}
      disconnect() { this.record.disconnected = true; }
    }
    const originalResizeObserver = globalThis.ResizeObserver;
    // @fluentui/react-positioning overwrites `window.ResizeObserver` with a
    // no-op class under NODE_ENV=test when a Tooltip mounts; ignore that write
    // so this test observes our own ResizeObserver lifecycle.
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      get: () => SpyResizeObserver,
      set: () => {},
    });
    try {
      const view = renderInApp(<Trigger clientWidth={120} content="Claude Code on a long account" scrollWidth={420} />);
      await settle();

      const trigger = screen.getByText('Claude Code on a long account');
      const triggerObservers = () => observers.filter(entry => entry.targets.includes(trigger));
      expect(triggerObservers()).toHaveLength(0);

      await hover(trigger);
      expect(screen.getByRole('tooltip').textContent).toBe('Claude Code on a long account');
      const openObservers = triggerObservers();
      expect(openObservers.length).toBeGreaterThanOrEqual(1);

      // Trigger widens while the tooltip is open: observer closes it and disconnects.
      trigger.dataset.clientWidth = '420';
      for (const observer of openObservers) observer.callback([], {} as ResizeObserver);
      await settle();

      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(openObservers.every(observer => observer.disconnected)).toBe(true);

      // Re-open on a truncated label, then shorten `content` to fit.
      trigger.dataset.clientWidth = '120';
      await hover(trigger);
      expect(screen.getByRole('tooltip').textContent).toBe('Claude Code on a long account');

      view.rerender(<Trigger clientWidth={120} content="Short" scrollWidth={80} />);
      await settle();
      expect(screen.queryByRole('tooltip')).toBeNull();
    } finally {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
    }
  });
});
