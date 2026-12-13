import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FloatingFreezeExemptContext,
  fluentComponents,
  setFloatingSurfaceFreeze,
  setOptionTextNormalizer,
} from '../src/index';
import { renderInApp } from './testing/render';

// Destructured at module evaluation time before any runtime hook is activated
// to verify that freeze and Option normalization work regardless of import order.
const { Button, Dropdown, Option, Popover, PopoverSurface, PopoverTrigger, Tooltip } = fluentComponents;

describe('fluentComponents runtime surface hooks', () => {
  afterEach(() => {
    setFloatingSurfaceFreeze(false);
    setOptionTextNormalizer(null);
    vi.useRealTimers();
  });

  it('freezes uncontrolled Popover dismissal while active and restores it after unfreezing', async () => {
    const onOpenChange = vi.fn();

    renderInApp(
      <Popover onOpenChange={onOpenChange}>
        <PopoverTrigger disableButtonEnhancement>
          <Button>Toggle popover</Button>
        </PopoverTrigger>
        <PopoverSurface>Popover content</PopoverSurface>
      </Popover>,
    );

    const trigger = screen.getByRole('button', { name: 'Toggle popover' });
    fireEvent.click(trigger);
    expect(await screen.findByText('Popover content')).toBeTruthy();

    setFloatingSurfaceFreeze(true);
    onOpenChange.mockClear();
    fireEvent.click(trigger);

    expect(screen.getByText('Popover content')).toBeTruthy();
    expect(onOpenChange).not.toHaveBeenCalled();

    setFloatingSurfaceFreeze(false);
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByText('Popover content')).toBeNull());
    expect(onOpenChange).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ open: false }));
  });

  it('keeps Popovers inside FloatingFreezeExemptContext dismissible while freeze is active', async () => {
    const onOpenChange = vi.fn();
    setFloatingSurfaceFreeze(true);

    renderInApp(
      <FloatingFreezeExemptContext value={true}>
        <Popover defaultOpen onOpenChange={onOpenChange}>
          <PopoverTrigger disableButtonEnhancement>
            <Button>Exempt popover</Button>
          </PopoverTrigger>
          <PopoverSurface>Exempt content</PopoverSurface>
        </Popover>
      </FloatingFreezeExemptContext>,
    );

    expect(await screen.findByText('Exempt content')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Exempt popover' }));

    await waitFor(() => expect(screen.queryByText('Exempt content')).toBeNull());
    expect(onOpenChange).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ open: false }));
  });

  it('freezes Tooltip dismissal while active unless inside FloatingFreezeExemptContext', () => {
    vi.useFakeTimers();
    const externalChange = vi.fn();
    const exemptChange = vi.fn();

    renderInApp(
      <>
        <Tooltip content="External tip" hideDelay={0} onVisibleChange={externalChange} relationship="inaccessible" showDelay={0}>
          <Button>External target</Button>
        </Tooltip>
        <FloatingFreezeExemptContext value={true}>
          <Tooltip content="Exempt tip" hideDelay={0} onVisibleChange={exemptChange} relationship="inaccessible" showDelay={0}>
            <Button>Exempt target</Button>
          </Tooltip>
        </FloatingFreezeExemptContext>
      </>,
    );

    const externalTarget = screen.getByRole('button', { name: 'External target' });
    const exemptTarget = screen.getByRole('button', { name: 'Exempt target' });

    expect(screen.queryByText('External tip')).toBeNull();
    fireEvent.pointerEnter(externalTarget);
    act(() => { vi.runAllTimers(); });
    expect(screen.getByText('External tip')).toBeTruthy();
    expect(externalChange).toHaveBeenCalledWith(expect.anything(), { visible: true });

    setFloatingSurfaceFreeze(true);
    externalChange.mockClear();
    fireEvent.pointerLeave(externalTarget);
    act(() => { vi.runAllTimers(); });
    expect(screen.getByText('External tip')).toBeTruthy();
    expect(externalChange).not.toHaveBeenCalled();

    expect(screen.queryByText('Exempt tip')).toBeNull();
    fireEvent.pointerEnter(exemptTarget);
    act(() => { vi.runAllTimers(); });
    expect(screen.getByText('Exempt tip')).toBeTruthy();
    expect(exemptChange).toHaveBeenCalledWith(expect.anything(), { visible: true });

    exemptChange.mockClear();
    fireEvent.pointerLeave(exemptTarget);
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByText('Exempt tip')).toBeNull();
    expect(exemptChange).toHaveBeenCalledWith(expect.anything(), { visible: false });

    setFloatingSurfaceFreeze(false);
    fireEvent.pointerLeave(externalTarget);
    act(() => { vi.runAllTimers(); });
    expect(screen.queryByText('External tip')).toBeNull();
    expect(externalChange).toHaveBeenCalledWith(expect.anything(), { visible: false });
  });

  it('applies and clears Option text normalization dynamically after destructuring', () => {
    const onOptionSelect = vi.fn();

    const view = renderInApp(
      <Dropdown onOptionSelect={onOptionSelect} open>
        <Option text="[marker]Alpha" value="alpha">Alpha</Option>
      </Dropdown>,
    );
    fireEvent.click(screen.getByRole('option', { name: 'Alpha' }));
    expect(onOptionSelect).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ optionText: '[marker]Alpha', optionValue: 'alpha' }),
    );

    setOptionTextNormalizer(text => text.replace(/^\[marker\]/, ''));
    view.rerender(
      <Dropdown onOptionSelect={onOptionSelect} open>
        <Option text="[marker]Beta" value="beta">Beta</Option>
      </Dropdown>,
    );
    fireEvent.click(screen.getByRole('option', { name: 'Beta' }));
    expect(onOptionSelect).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ optionText: 'Beta', optionValue: 'beta' }),
    );

    setOptionTextNormalizer(null);
    view.rerender(
      <Dropdown onOptionSelect={onOptionSelect} open>
        <Option text="[marker]Gamma" value="gamma">Gamma</Option>
      </Dropdown>,
    );
    fireEvent.click(screen.getByRole('option', { name: 'Gamma' }));
    expect(onOptionSelect).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ optionText: '[marker]Gamma', optionValue: 'gamma' }),
    );
  });
});
