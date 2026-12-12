import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SettingsExpander } from '../../../src/components/ui/settings-card';
import { fluentComponents } from '../../../src/fluent';

const { FluentProvider, webLightTheme } = fluentComponents;

const mockRect = (top: number, height: number): DOMRect => ({
  bottom: top + height,
  height,
  left: 0,
  right: 400,
  toJSON: () => ({}),
  top,
  width: 400,
  x: 0,
  y: top,
});

const stubScrollport = (element: HTMLElement, { clientHeight, scrollHeight, top = 0 }: {
  clientHeight: number;
  scrollHeight: number;
  top?: number;
}) => {
  element.style.overflowY = 'auto';
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: scrollHeight });
  element.getBoundingClientRect = () => mockRect(top, clientHeight);
};

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe() {}
  unobserve() {}
  disconnect() {}

  trigger() {
    this.callback([], this as unknown as ResizeObserver);
  }
}

describe('SettingsExpander', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    cleanup();
    FakeResizeObserver.instances = [];
    globalThis.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
  });

  it('keeps the trailing action mounted across expandable transitions and scrolls revealed content into view with bottom margin', () => {
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0);
      return 1;
    });

    function Harness() {
      const [mode, setMode] = useState<'auto' | 'custom'>('auto');
      return (
        <FluentProvider theme={webLightTheme}>
          <div data-testid="scrollport">
            <SettingsExpander
              action={
                <button
                  data-testid="mode-action"
                  onClick={() => setMode(current => (current === 'auto' ? 'custom' : 'auto'))}
                  type="button"
                >
                  {mode}
                </button>
              }
              expandable={mode === 'custom'}
              header="Auto-approval"
              revealOn={mode === 'custom'}
            >
              <input aria-label="Rule 1" defaultValue="codex-auto-review" />
            </SettingsExpander>
          </div>
        </FluentProvider>
      );
    }

    render(<Harness />);
    const scrollport = screen.getByTestId('scrollport');
    stubScrollport(scrollport, { clientHeight: 400, scrollHeight: 800, top: 0 });
    scrollport.scrollTop = 0;

    const actionBefore = screen.getByTestId('mode-action');
    const row = actionBefore.closest('[data-testid="scrollport"] > div') as HTMLElement;
    let rowHeight = 68;
    const rowTop = 300;
    row.getBoundingClientRect = () => mockRect(rowTop - scrollport.scrollTop, rowHeight);

    // Non-expandable mode exposes no disclosure button or expanded body.
    expect(screen.queryByRole('button', { name: 'Auto-approval' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Rule 1' })).toBeNull();

    // Switching to Custom preserves the action node, opens automatically, and
    // scrolls the scrollport down by the overflow plus the 24px bottom margin.
    rowHeight = 200;
    fireEvent.click(actionBefore);
    expect(screen.getByTestId('mode-action')).toBe(actionBefore);
    expect(screen.getByRole('button', { name: 'Auto-approval' }).getAttribute('aria-expanded')).toBe('true');
    // row bottom was 300 + 200 = 500; with 24px margin -> 524 - 400 = 124px scroll.
    expect(scrollport.scrollTop).toBe(124);

    // Once open, growing taller while focus is inside smoothly scrolls the new
    // bottom edge + 24px margin into view.
    const scrollBySpy = vi.fn(({ top }: ScrollToOptions) => {
      scrollport.scrollTop += top ?? 0;
    });
    scrollport.scrollBy = scrollBySpy as unknown as typeof scrollport.scrollBy;

    // End the opening reveal window by simulating the transition completing.
    const frame = row.children[1] as HTMLElement;
    fireEvent.transitionEnd(frame);

    const input = screen.getByRole('textbox', { name: 'Rule 1' });
    input.getBoundingClientRect = () => mockRect(300 - scrollport.scrollTop + 76, 34);
    input.focus();

    rowHeight = 260;
    FakeResizeObserver.instances.at(-1)?.trigger();
    expect(scrollBySpy).toHaveBeenCalledWith({ top: 60, behavior: 'smooth' });
    expect(scrollport.scrollTop).toBe(184);

    // Growing while focus is outside the expander does not move the scrollport.
    input.blur();
    scrollBySpy.mockClear();
    rowHeight = 310;
    FakeResizeObserver.instances.at(-1)?.trigger();
    expect(scrollBySpy).not.toHaveBeenCalled();
  });

  it('does not scroll on initial mount when defaultOpen is true', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0);
      return 1;
    });
    render(
      <FluentProvider theme={webLightTheme}>
        <div data-testid="scrollport">
          <SettingsExpander defaultOpen header="Already open">
            <div>Body</div>
          </SettingsExpander>
        </div>
      </FluentProvider>,
    );
    const scrollport = screen.getByTestId('scrollport');
    stubScrollport(scrollport, { clientHeight: 300, scrollHeight: 900 });
    expect(scrollport.scrollTop).toBe(0);
  });
});
