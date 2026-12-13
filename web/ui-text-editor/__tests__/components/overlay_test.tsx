import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import UiTextEditorOverlay from '../../src/components/overlay';
import { defaultKeyMarkerChannel } from '../../src/core/markers';
import { __testing as storeTesting, useUiTextEditorStore } from '../../src/store';
import { i18n, setLanguage } from '@floway-dev/web-i18n';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { fluentComponents } from '@floway-dev/web-winui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const { Button, Dropdown, Option, Popover, PopoverSurface, PopoverTrigger } = fluentComponents;

const wrapWithKeyMarkers = defaultKeyMarkerChannel.wrap;

stubLocalStorage();

describe('UiTextEditorOverlay', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    storeTesting.reset();
    await setLanguage('en');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stays hidden with zero edits until Alt is held, and freezes external pointerleave while Alt is down', async () => {
    const onExternalLeave = vi.fn();
    renderInApp(
      <>
        <button data-testid="trigger" onMouseLeave={onExternalLeave} type="button">
          {wrapWithKeyMarkers('Cancel', 'ui.cancel')}
        </button>
        <UiTextEditorOverlay />
      </>,
    );

    expect(screen.queryByRole('region', { name: 'UI text editor' })).toBeNull();

    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    expect(await screen.findByRole('region', { name: 'UI text editor' })).toBeTruthy();

    fireEvent.mouseLeave(screen.getByTestId('trigger'));
    expect(onExternalLeave).not.toHaveBeenCalled();

    fireEvent.keyUp(window, { key: 'Alt', altKey: false });
    await waitFor(() => expect(screen.queryByRole('region', { name: 'UI text editor' })).toBeNull());
  });

  it('opens the flyout on Alt+click without triggering the underlying button and intercepts Escape', async () => {
    const onButtonClick = vi.fn();
    const onExternalEscape = vi.fn();
    window.addEventListener('keydown', onExternalEscape);

    const { container } = renderInApp(
      <>
        <button data-testid="target-btn" onClick={onButtonClick} type="button">
          {wrapWithKeyMarkers('Cancel', 'ui.cancel')}
        </button>
        <UiTextEditorOverlay />
      </>,
    );

    const button = screen.getByTestId('target-btn');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 100, 32));
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [button, container, document.body],
    });

    await waitFor(() => {
      expect(button.textContent).toBe('Cancel');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    fireEvent.click(button, { altKey: true, button: 0, clientX: 60, clientY: 50 });

    expect(onButtonClick).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: 'Edit' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit' })).toBeNull());
    expect(onExternalEscape).not.toHaveBeenCalled();

    window.removeEventListener('keydown', onExternalEscape);
    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });

  it('auto-opens the header selector for multi-key hits, closes it before the dialog on Escape, and switches keys', async () => {
    const { container } = renderInApp(
      <>
        <p data-testid="multi-key">
          {`${wrapWithKeyMarkers('Cancel', 'ui.cancel')} ${wrapWithKeyMarkers('Save', 'uiTextEditor.save')}`}
        </p>
        <UiTextEditorOverlay />
      </>,
    );

    const target = screen.getByTestId('multi-key');
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 160, 24));
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [target, container, document.body],
    });

    await waitFor(() => {
      expect(target.textContent).toBe('Cancel Save');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    fireEvent.click(target, { altKey: true, button: 0, clientX: 60, clientY: 50 });

    const dialog = await screen.findByRole('dialog', { name: 'Edit' });
    const listbox = screen.getByRole('listbox');
    expect(listbox.classList.contains('floway-scroll-area')).toBe(true);
    expect(dialog.querySelector('.floway-scroll-area.floway-ui-text-editor-body-scroll')).not.toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Edit' })).toBeTruthy();

    const trigger = screen.getByRole('button', { name: 'uiTextEditor.save' });
    fireEvent.click(trigger);
    const otherOption = screen.getByRole('option', { name: /ui\.cancel/ });
    fireEvent.click(otherOption);

    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(screen.getByRole('button', { name: 'ui.cancel' })).toBeTruthy();

    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });
  it('anchors the hover tag inside the viewport with a hidden-label suffix for full-height targets', async () => {
    const { container } = renderInApp(
      <>
        <nav
          aria-label={wrapWithKeyMarkers('Navigation', 'app.navigation.label')}
          data-testid="full-nav"
        />
        <UiTextEditorOverlay />
      </>,
    );

    const nav = screen.getByTestId('full-nav');
    vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, window.innerHeight));
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [nav, container, document.body],
    });

    await waitFor(() => {
      expect(nav.getAttribute('aria-label')).toBe('Navigation');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    fireEvent.pointerMove(window, { altKey: true, clientX: 100, clientY: 200 });

    const tag = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('.floway-ui-text-editor-highlight-tag');
      expect(el).not.toBeNull();
      return el!;
    });

    expect(tag.textContent).toBe('app.navigation.label (hidden label)');
    const top = Number.parseFloat(tag.style.top);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top).toBeLessThanOrEqual(window.innerHeight - 32);

    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });
  it('renders a unified multi-line SVG contour when a wrapped text key spans multiple line rects', async () => {
    const { container } = renderInApp(
      <>
        <div data-testid="wrapped-hint">
          {wrapWithKeyMarkers('Protocol-native fields override the controls above.', 'playground.customJsonHint')}
        </div>
        <UiTextEditorOverlay />
      </>,
    );

    const hint = screen.getByTestId('wrapped-hint');
    const line1 = new DOMRect(20, 200, 250, 18);
    const line2 = new DOMRect(20, 220, 44, 18);
    vi.spyOn(hint, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 200, 250, 38));
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([line1, line2] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 200, 250, 38));
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [hint, container, document.body],
    });

    await waitFor(() => {
      expect(hint.textContent).toBe('Protocol-native fields override the controls above.');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    fireEvent.pointerMove(window, { altKey: true, clientX: 120, clientY: 208 });

    await waitFor(() => {
      const el = document.querySelector<SVGSVGElement>('.floway-ui-text-editor-highlight-svg');
      expect(el).not.toBeNull();
    });

    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });
  it('clamps wide hover tags near the right edge inside the viewport bounds', async () => {
    const { container } = renderInApp(
      <>
        <button
          aria-label={wrapWithKeyMarkers('Refresh', 'permissions.actions.refreshVeryLongKeyName')}
          data-testid="top-right-refresh"
          type="button"
        />
        <UiTextEditorOverlay />
      </>,
    );

    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const button = screen.getByTestId('top-right-refresh');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(viewportWidth - 40, 12, 32, 32));
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('floway-ui-text-editor-highlight-tag')) {
        return new DOMRect(0, 0, 340, 24);
      }
      return originalGetBoundingClientRect.call(this);
    });
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [button, container, document.body],
    });

    await waitFor(() => {
      expect(button.getAttribute('aria-label')).toBe('Refresh');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    fireEvent.pointerMove(window, { altKey: true, clientX: viewportWidth - 20, clientY: 24 });

    await waitFor(() => {
      const tag = document.querySelector<HTMLElement>('.floway-ui-text-editor-highlight-tag');
      expect(tag).not.toBeNull();
      const left = Number.parseFloat(tag!.style.left);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 340).toBeLessThanOrEqual(viewportWidth - 8);
    });

    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });
  it('opens the flyout on Alt+pointerdown so disabled buttons without click events remain editable', async () => {
    const { container } = renderInApp(
      <>
        <button data-testid="disabled-dropdown" disabled role="combobox" type="button">
          {wrapWithKeyMarkers('No API Keys', 'playground.noKeyOption')}
        </button>
        <UiTextEditorOverlay />
      </>,
    );

    const button = screen.getByTestId('disabled-dropdown');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 40, 240, 34));
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [button, container, document.body],
    });

    await waitFor(() => {
      expect(button.textContent).toBe('No API Keys');
      expect(useUiTextEditorStore.getState().initialized).toBe(true);
    });

    // Disabled controls suppress click events, so exercise the pointerdown capture path.
    fireEvent.pointerDown(button, { altKey: true, button: 0, clientX: 120, clientY: 56 });

    const dialog = await screen.findByRole('dialog', { name: 'Edit' });
    expect(dialog.querySelector('.floway-ui-text-editor-header-key')?.textContent).toBe('playground.noKeyOption');

    if (originalElementsFromPoint === undefined) {
      delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    } else {
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
    }
  });
  it('attaches and restores CSS anchor-name with relative highlight offsets when anchor positioning is supported', async () => {
    const originalCss = globalThis.CSS;
    Object.defineProperty(globalThis, 'CSS', {
      configurable: true,
      value: { supports: () => true },
    });

    const { container } = renderInApp(
      <>
        <button data-testid="anchored-btn" type="button">
          {wrapWithKeyMarkers('Cancel', 'ui.cancel')}
        </button>
        <UiTextEditorOverlay />
      </>,
    );

    const button = screen.getByTestId('anchored-btn');
    button.style.setProperty('anchor-name', '--existing-anchor');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 60, 120, 32));
    const textRect = new DOMRect(64, 67, 46, 18);
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([textRect] as unknown as DOMRectList);
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(textRect);
    const originalElementsFromPoint = (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [button, container, document.body],
    });

    try {
      await waitFor(() => {
        expect(button.textContent).toBe('Cancel');
        expect(useUiTextEditorStore.getState().initialized).toBe(true);
      });

      fireEvent.pointerMove(window, { altKey: true, clientX: 80, clientY: 75 });

      const highlight = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('.floway-ui-text-editor-highlight');
        expect(el).not.toBeNull();
        return el!;
      });
      expect(highlight.getAttribute('data-anchored')).toBe('true');
      expect(highlight.style.getPropertyValue('--floway-ute-offset-x')).toBe('22px');
      expect(highlight.style.getPropertyValue('--floway-ute-offset-y')).toBe('5px');
      expect(button.style.getPropertyValue('anchor-name')).toContain('--floway-ute-hover-anchor');
      const tag = document.querySelector<HTMLElement>('.floway-ui-text-editor-highlight-tag');
      expect(tag?.getAttribute('data-anchored')).toBe('true');
      expect(tag?.style.getPropertyValue('--floway-ute-offset-x')).toBe('24px');
      expect(tag?.style.getPropertyValue('--floway-ute-offset-y')).toBe('-23px');

      fireEvent.keyUp(window, { key: 'Alt', altKey: false });
      await waitFor(() => expect(button.style.getPropertyValue('anchor-name')).toBe('--existing-anchor'));
    } finally {
      Object.defineProperty(globalThis, 'CSS', { configurable: true, value: originalCss });
      if (originalElementsFromPoint === undefined) {
        delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
      } else {
        Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: originalElementsFromPoint });
      }
    }
  });

  it('mounts ScrollArea hosts for the edits panel active and history lists', async () => {
    renderInApp(<UiTextEditorOverlay />);
    await waitFor(() => expect(useUiTextEditorStore.getState().initialized).toBe(true));

    act(() => {
      const store = useUiTextEditorStore.getState();
      store.saveEntry({
        key: 'ui.cancel',
        values: { en: 'Dismiss' },
        note: '',
      });
      const snapshot = store.createExportSnapshot();
      expect(snapshot).not.toBeNull();
      store.commitExportSnapshot(snapshot!);
      store.saveEntry({
        key: 'ui.cancel',
        values: { en: 'Apply' },
        note: '',
      });
    });

    fireEvent.click(await screen.findByRole('button', {
      name: i18n.t('uiTextEditor.editsCount', { count: 1 }),
    }));
    const panel = await screen.findByRole('dialog', {
      name: i18n.t('uiTextEditor.panelTitle'),
    });
    expect(panel.querySelector('.floway-scroll-area.floway-ui-text-editor-body-scroll')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', {
      name: i18n.t('uiTextEditor.historyTitle'),
    }));
    await waitFor(() => {
      expect(panel.querySelector('.floway-scroll-area.floway-ui-text-editor-body-scroll')).not.toBeNull();
      expect(screen.getByText(i18n.t('uiTextEditor.currentEdits'))).toBeTruthy();
    });
  });

  it('freezes external Fluent Popovers while Alt is held and strips Option text markers', async () => {
    const onOptionSelect = vi.fn();

    renderInApp(
      <>
        <Popover>
          <PopoverTrigger disableButtonEnhancement>
            <Button>Open menu</Button>
          </PopoverTrigger>
          <PopoverSurface>Frozen body</PopoverSurface>
        </Popover>
        <Dropdown aria-label="Sample select" onOptionSelect={onOptionSelect}>
          <Option text={wrapWithKeyMarkers('Cancel', 'ui.cancel')} value="cancel">
            {wrapWithKeyMarkers('Cancel', 'ui.cancel')}
          </Option>
        </Dropdown>
        <UiTextEditorOverlay />
      </>,
    );

    await waitFor(() => expect(useUiTextEditorStore.getState().initialized).toBe(true));

    const trigger = screen.getByRole('button', { name: 'Open menu' });
    fireEvent.click(trigger);
    expect(await screen.findByText('Frozen body')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Alt', altKey: true });
    fireEvent.click(trigger);
    expect(screen.getByText('Frozen body')).toBeTruthy();

    fireEvent.keyUp(window, { key: 'Alt', altKey: false });
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByText('Frozen body')).toBeNull());

    fireEvent.click(screen.getByRole('combobox', { name: 'Sample select' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Cancel' }));
    expect(onOptionSelect).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ optionText: 'Cancel', optionValue: 'cancel' }),
    );
  });
});
