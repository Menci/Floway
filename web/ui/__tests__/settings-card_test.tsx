import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SettingsExpander, SettingsExpanderItem } from '../src/settings-card';
import { FluentProvider, winuiLightTheme } from '@floway-dev/web-winui';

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
        <FluentProvider theme={winuiLightTheme}>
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

    expect(screen.queryByRole('button', { name: 'Auto-approval' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Rule 1' })).toBeNull();

    rowHeight = 200;
    fireEvent.click(actionBefore);
    expect(screen.getByTestId('mode-action')).toBe(actionBefore);
    expect(screen.getByRole('button', { name: 'Auto-approval' }).getAttribute('aria-expanded')).toBe('true');
    // row bottom was 300 + 200 = 500; with 24px margin -> 524 - 400 = 124px scroll.
    expect(scrollport.scrollTop).toBe(124);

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

    input.blur();
    scrollBySpy.mockClear();
    rowHeight = 310;
    FakeResizeObserver.instances.at(-1)?.trigger();
    expect(scrollBySpy).not.toHaveBeenCalled();
  });

  it('keeps the track minimum at zero so collapsed content cannot prop the expander open', () => {
    render(
      <FluentProvider theme={winuiLightTheme}>
        <SettingsExpander header="Options">
          <input aria-label="Option" />
        </SettingsExpander>
      </FluentProvider>,
    );
    const disclosure = screen.getByRole('button', { name: 'Options' });
    const frame = screen.getByLabelText('Option').closest<HTMLElement>('[inert]')!;
    expect(getComputedStyle(frame).gridTemplateRows).toBe('minmax(0, 0fr)');
    fireEvent.click(disclosure);
    expect(frame.hasAttribute('inert')).toBe(false);
    expect(getComputedStyle(frame).gridTemplateRows).toBe('minmax(0, 1fr)');
    fireEvent.click(disclosure);
    expect(frame.hasAttribute('inert')).toBe(true);
    expect(getComputedStyle(frame).gridTemplateRows).toBe('minmax(0, 0fr)');
  });

  it('does not scroll on initial mount when defaultOpen is true', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0);
      return 1;
    });
    render(
      <FluentProvider theme={winuiLightTheme}>
        <div
          data-testid="scrollport"
          ref={node => {
            if (node === null) return;
            stubScrollport(node, { clientHeight: 300, scrollHeight: 900, top: 0 });
            node.scrollTop = 0;
            const row = node.firstElementChild as HTMLElement | null;
            if (row !== null) {
              row.getBoundingClientRect = () => mockRect(200, 200);
            }
          }}
        >
          <SettingsExpander defaultOpen header="Already open">
            <div>Body</div>
          </SettingsExpander>
        </div>
      </FluentProvider>,
    );
    expect(screen.getByTestId('scrollport').scrollTop).toBe(0);
  });

  it('aligns expander trailing actions to the 44px chevron gutter and drops sub-row icon indent when no header icon is present', () => {
    render(
      <FluentProvider theme={winuiLightTheme}>
        <div data-testid="with-icon">
          <SettingsExpander action={<button type="button">Header action</button>} contentFlush defaultOpen header="With icon" icon={<span aria-hidden />}>
            <SettingsExpanderItem action={<button type="button">Sub action</button>} header="Sub row" />
          </SettingsExpander>
        </div>
        <div data-testid="without-icon">
          <SettingsExpander contentFlush defaultOpen header="Without icon">
            <SettingsExpanderItem header="Plain sub row" />
          </SettingsExpander>
        </div>
      </FluentProvider>,
    );

    const headerActionSlot = screen.getByRole('button', { name: 'Header action' }).parentElement!;
    expect(getComputedStyle(headerActionSlot).marginInlineEnd).toBe('4px');

    const withIconItem = screen.getByText('Sub row').closest('[role="group"] > div') as HTMLElement;
    expect(getComputedStyle(withIconItem).paddingInlineEnd).toBe('44px');

    const withIconRow = screen.getByTestId('with-icon').firstElementChild as HTMLElement;
    const withoutIconRow = screen.getByTestId('without-icon').firstElementChild as HTMLElement;
    expect(getComputedStyle(withIconRow).getPropertyValue('--floway-expander-item-start').trim()).toBe('');
    expect(getComputedStyle(withoutIconRow).getPropertyValue('--floway-expander-item-start').trim()).toBe('16px');
  });
});
