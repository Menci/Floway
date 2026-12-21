import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MultiselectCombobox } from '../src/multiselect-combobox';
import { renderInApp } from '@floway-dev/web-winui/testing';

describe('multiselect combobox', () => {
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

    expect(await screen.findByRole('menuitemcheckbox', { name: 'retired-model' })).toBeTruthy();
    const clear = screen.getByRole('menuitemcheckbox', { name: 'All models' });
    expect(clear.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(clear);
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Models' }).placeholder).toBe('All models');
    expect(screen.getByRole('menuitemcheckbox', { name: 'All models' }).getAttribute('aria-checked')).toBe('true');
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
