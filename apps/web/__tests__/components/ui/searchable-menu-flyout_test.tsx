import { act, fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  SearchableMenuFlyout,
  filterSearchableMenuItems,
  type SearchableMenuItem,
} from '../../../src/components/ui/searchable-menu-flyout';
import { renderInApp } from '../../render';

const ITEMS: SearchableMenuItem[] = [
  { id: 'k-mac', label: 'Claude Code — MacBook Pro' },
  { id: 'k-prod', label: 'Production Backend' },
  { id: 'k-stage', label: 'Staging CI Runner' },
  { id: 'k-legacy', label: 'Legacy Experiment' },
];

function Harness({
  initialHasScroll = false,
  initialQuery = '',
  initialScrollTop = 0,
  initialSelectedId = 'k-stage',
  onSelect,
}: {
  initialHasScroll?: boolean;
  initialQuery?: string;
  initialScrollTop?: number;
  initialSelectedId?: string;
  onSelect: (item: SearchableMenuItem) => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [scrollTop, setScrollTop] = useState(initialScrollTop);
  const [hasSavedScroll, setHasSavedScroll] = useState(initialHasScroll);
  const selected = ITEMS.find(item => item.id === initialSelectedId) ?? ITEMS[0]!;

  return <SearchableMenuFlyout
    clearAriaLabel="Clear filter"
    emptyLabel="No matching API keys"
    hasSavedScroll={hasSavedScroll}
    items={ITEMS}
    listAriaLabel="API keys"
    onQueryChange={next => {
      setQuery(next);
      setScrollTop(0);
      setHasSavedScroll(false);
    }}
    onScrollTopChange={next => {
      setScrollTop(next);
      setHasSavedScroll(true);
    }}
    onSelect={onSelect}
    placeholder="Filter API keys"
    query={query}
    scrollTop={scrollTop}
    searchAriaLabel="Filter API keys"
    selectedId={selected.id}
    triggerAriaLabel={`${selected.label}, switch API key`}
    triggerLabel={selected.label}
  />;
}

describe('SearchableMenuFlyout', () => {
  it('ranks exact, prefix, word-prefix, and substring matches in order', () => {
    const ranked = filterSearchableMenuItems(ITEMS, 'pro').map(item => item.id);
    expect(ranked).toEqual(['k-prod', 'k-mac']);
  });

  it('auto-focuses the search input, highlights current item before typing, highlights top match while typing, and supports keyboard selection', async () => {
    const onSelect = vi.fn();
    renderInApp(<Harness onSelect={onSelect} />);

    const trigger = screen.getByRole('button', { name: 'Staging CI Runner, switch API key' });
    await act(async () => {
      fireEvent.click(trigger);
    });

    const input = screen.getByRole<HTMLInputElement>('combobox', { name: 'Filter API keys' });
    expect(document.activeElement).toBe(input);

    // Before typing, the current page's option is both selected and active.
    const stageOption = screen.getByRole('option', { name: 'Staging CI Runner' });
    expect(stageOption.getAttribute('aria-selected')).toBe('true');
    expect(stageOption.getAttribute('data-active')).toBe('true');

    // Typing filters the list and automatically highlights the top-ranked match.
    await act(async () => {
      fireEvent.change(input, { target: { value: 'pro' } });
    });
    const options = screen.getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual([
      'Production Backend',
      'Claude Code — MacBook Pro',
    ]);
    expect(options[0]!.getAttribute('data-active')).toBe('true');
    expect(options[1]!.getAttribute('data-active')).toBeNull();

    // ArrowDown moves the highlight to the second match while keeping input focused.
    await act(async () => {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
    });
    expect(document.activeElement).toBe(input);
    expect(options[0]!.getAttribute('data-active')).toBeNull();
    expect(options[1]!.getAttribute('data-active')).toBe('true');

    // Enter selects the active match and closes the flyout.
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(onSelect).toHaveBeenCalledWith(ITEMS[0]);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('restores saved filter query and list scroll position when reopened', async () => {
    const onSelect = vi.fn();
    renderInApp(<Harness onSelect={onSelect} />);

    const trigger = screen.getByRole('button', { name: 'Staging CI Runner, switch API key' });
    await act(async () => {
      fireEvent.click(trigger);
    });

    const input = screen.getByRole<HTMLInputElement>('combobox', { name: 'Filter API keys' });
    await act(async () => {
      fireEvent.change(input, { target: { value: 'e' } });
    });

    const viewport = document.querySelector<HTMLDivElement>('.floway-searchable-menu-viewport')!;
    viewport.scrollTop = 72;
    await act(async () => {
      fireEvent.scroll(viewport);
    });

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Escape' });
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      fireEvent.click(trigger);
    });
    const reopenedInput = screen.getByRole<HTMLInputElement>('combobox', { name: 'Filter API keys' });
    expect(reopenedInput.value).toBe('e');
    const reopenedViewport = document.querySelector<HTMLDivElement>('.floway-searchable-menu-viewport')!;
    expect(reopenedViewport.scrollTop).toBe(72);

    // Clearing the filter restores the active highlight to the currently selected item.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    });
    expect(reopenedInput.value).toBe('');
    expect(screen.getByRole('option', { name: 'Staging CI Runner' }).getAttribute('data-active')).toBe('true');
  });
});
