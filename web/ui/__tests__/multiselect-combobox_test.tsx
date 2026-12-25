import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MultiselectCombobox } from '../src/multiselect-combobox';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('multiselect combobox', () => {
  it('keeps the scroll position through listbox measurement and follows keyboard navigation', async () => {
    renderInApp(<MultiselectCombobox
      ariaLabel="Models" onChange={() => {}} placeholder="All" value={[]}
      options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]}
    />);
    const input = screen.getByRole('combobox');
    fireEvent.click(input);
    const option = await screen.findByRole('menuitemcheckbox', { name: 'A' });
    const viewport = option.closest<HTMLElement>('.floway-combobox-listbox-viewport')!;
    const listbox = viewport.parentElement!;
    const reposition = async () => {
      const positioned = new Promise<void>(resolve => listbox.addEventListener('fui-positioningend', () => resolve(), { once: true }));
      // happy-dom has no layout. Simulate the clamp while Fluent measures the unconstrained list.
      viewport.scrollTop = 0;
      window.dispatchEvent(new Event('resize'));
      await positioned;
    };

    viewport.scrollTop = 300;
    fireEvent.scroll(viewport);
    await reposition();
    expect(viewport.scrollTop).toBe(300);

    viewport.scrollTop = 40;
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(screen.getByRole('menuitemcheckbox', { name: 'B' }).id);
    await reposition();
    expect(viewport.scrollTop).toBe(40);
  });

  it('keeps an open filter focused but blocks changes during refresh', async () => {
    const onChange = vi.fn();
    const filter = (disabled: boolean) => <MultiselectCombobox
      ariaLabel="Models" disabled={disabled} onChange={onChange}
      options={[{ value: 'a', label: 'A' }]} placeholder="All" value={[]}
    />;
    const { rerender } = renderInApp(filter(false));
    const input = screen.getByRole<HTMLInputElement>('combobox');
    input.focus();
    fireEvent.click(input);
    const option = await screen.findByRole('menuitemcheckbox', { name: 'A' });
    rerender(filter(true));
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    fireEvent.click(option);
    expect(onChange).not.toHaveBeenCalled();
    rerender(filter(false));
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['a']);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.getAttribute('aria-expanded')).toBe('false');
    rerender(filter(true));
    expect(input.disabled).toBe(true);
  });

  it('keeps a selected value operable after it leaves the available options', async () => {
    function Host() {
      const [value, setValue] = useState(['retired-model']);
      return <MultiselectCombobox
        ariaLabel="Models"
        clearLabel="All models"
        onChange={setValue}
        options={[{ value: 'current-model', label: 'Current model' }]}
        placeholder={value.length === 0 ? 'All models' : `${value.length} selected`}
        value={value}
      />;
    }

    renderInApp(<Host />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Models' }));

    const retired = await screen.findByRole('menuitemcheckbox', { name: 'retired-model' });
    fireEvent.click(retired);
    expect(retired.getAttribute('aria-checked')).toBe('false');
    expect(retired.isConnected).toBe(true);
    fireEvent.click(retired);
    const clear = screen.getByRole('menuitemcheckbox', { name: 'All models' });
    expect(clear.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(clear);
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Models' }).placeholder).toBe('All models');
    expect(screen.getByRole('menuitemcheckbox', { name: 'All models' }).getAttribute('aria-checked')).toBe('true');
    const input = screen.getByRole('combobox', { name: 'Models' });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.click(input);
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Current model' })).toBeTruthy();
    expect(screen.queryByRole('menuitemcheckbox', { name: 'retired-model' })).toBeNull();
  });

  it('defers option rendering until the popup opens', async () => {
    const renderOption = vi.fn((option: { label: string }) => option.label);
    renderInApp(
      <MultiselectCombobox
        ariaLabel="Models"
        onChange={() => {}}
        options={[
          { value: 'model-a', label: 'Model A' },
          { value: 'model-b', label: 'Model B' },
        ]}
        placeholder="1 selected"
        renderOption={renderOption}
        value={['model-a']}
      />,
    );

    expect(renderOption).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('combobox', { name: 'Models' }));
    expect(await screen.findByRole('menuitemcheckbox', { name: 'Model A' })).toBeTruthy();
    expect(renderOption).toHaveBeenCalledTimes(2);
  });
});
