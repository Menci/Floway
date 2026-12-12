import type { PopoverTriggerChildProps, PositioningShorthand } from '@fluentui/react-components';
import { ChevronDown16Regular, Search16Regular } from '@fluentui/react-icons';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';

import { FieldClearIcon } from './field-clear-icon';
import { useScrollAreaHost } from './scroll-area';
import { useTruncation } from './truncation-tooltip';
import { fluentComponents } from '@floway-dev/web-winui';

const { Popover, PopoverSurface, PopoverTrigger, Tooltip, mergeClasses, useMergedRefs } = fluentComponents;

const WORD_BOUNDARY_RE = /[\s\-_/.—–]+/u;
const VIEWPORT_ITEM_PADDING_PX = 4;

const DEFAULT_POSITIONING: PositioningShorthand = {
  position: 'below',
  align: 'start',
  offset: { mainAxis: 4 },
  fallbackPositions: ['above-start'],
  overflowBoundaryPadding: 8,
};

export interface SearchableMenuItem {
  id: string;
  label: string;
  icon?: ReactNode | undefined;
}

export const filterSearchableMenuItems = <T extends SearchableMenuItem>(
  items: readonly T[],
  rawQuery: string,
): T[] => {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (query === '') return [...items];

  const exact: T[] = [];
  const prefix: T[] = [];
  const wordPrefix: T[] = [];
  const substring: T[] = [];

  for (const item of items) {
    const label = item.label.toLocaleLowerCase();
    if (!label.includes(query)) continue;
    if (label === query) {
      exact.push(item);
    } else if (label.startsWith(query)) {
      prefix.push(item);
    } else if (label.split(WORD_BOUNDARY_RE).some(word => word.startsWith(query))) {
      wordPrefix.push(item);
    } else {
      substring.push(item);
    }
  }

  return [...exact, ...prefix, ...wordPrefix, ...substring];
};

// Adjusts only the flyout's own list viewport without nudging outer page
// scrollers, and stays safe in test environments where scrollIntoView is absent.
const scrollOptionIntoViewport = (viewport: HTMLElement, option: HTMLElement): boolean => {
  const viewportRect = viewport.getBoundingClientRect();
  const optionRect = option.getBoundingClientRect();
  if (viewportRect.height === 0 || optionRect.height === 0) return false;
  const previous = viewport.scrollTop;
  if (optionRect.top < viewportRect.top + VIEWPORT_ITEM_PADDING_PX) {
    viewport.scrollTop -= (viewportRect.top + VIEWPORT_ITEM_PADDING_PX) - optionRect.top;
  } else if (optionRect.bottom > viewportRect.bottom - VIEWPORT_ITEM_PADDING_PX) {
    viewport.scrollTop += optionRect.bottom - (viewportRect.bottom - VIEWPORT_ITEM_PADDING_PX);
  }
  return viewport.scrollTop !== previous;
};

const initialActiveIdFor = <T extends SearchableMenuItem>(
  items: readonly T[],
  filtered: readonly T[],
  selectedId: string | null,
  query: string,
): string | null => {
  if (query.trim() === '') {
    if (selectedId !== null && items.some(item => item.id === selectedId)) return selectedId;
    return filtered[0]?.id ?? null;
  }
  if (selectedId !== null && filtered.some(item => item.id === selectedId)) return selectedId;
  return filtered[0]?.id ?? null;
};

function SearchableMenuContent<T extends SearchableMenuItem>({
  clearAriaLabel,
  emptyLabel,
  hasSavedScroll,
  items,
  listAriaLabel,
  onClose,
  onQueryChange,
  onScrollTopChange,
  onSelect,
  open,
  placeholder,
  query,
  scrollTop,
  searchAriaLabel,
  selectedId,
}: {
  clearAriaLabel: string;
  emptyLabel: string;
  hasSavedScroll: boolean;
  items: readonly T[];
  listAriaLabel: string;
  onClose: (reason: 'escape' | 'select' | 'dismiss') => void;
  onQueryChange: (query: string) => void;
  onScrollTopChange: (scrollTop: number) => void;
  onSelect: (item: T) => void;
  open: boolean;
  placeholder: string;
  query: string;
  scrollTop: number;
  searchAriaLabel: string;
  selectedId: string | null;
}) {
  const listboxId = useId();
  const optionIdPrefix = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef(new Map<string, HTMLDivElement>());
  const ignoredScrollTopRef = useRef<number | null>(null);
  const pendingRevealIdRef = useRef<string | null>(null);
  const { hostProps, viewportRef, viewportStyle } = useScrollAreaHost({ axes: 'vertical', noTabIndex: true });

  const filtered = useMemo(() => filterSearchableMenuItems(items, query), [items, query]);

  const [activeId, setActiveId] = useState<string | null>(() => initialActiveIdFor(items, filtered, selectedId, query));

  // Keep active highlight valid if the list changes while open (e.g. store reload).
  const resolvedActiveId = useMemo(() => {
    if (activeId !== null && filtered.some(item => item.id === activeId)) return activeId;
    return initialActiveIdFor(items, filtered, selectedId, query);
  }, [activeId, filtered, items, selectedId, query]);

  const optionDomId = useCallback(
    (id: string) => `${optionIdPrefix}-${encodeURIComponent(id)}`,
    [optionIdPrefix],
  );

  const registerOption = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) optionRefs.current.set(id, node);
    else optionRefs.current.delete(id);
  }, []);

  // Auto-focus the borderless search input on open and restore the saved list
  // scroll position (or reveal the current selection when no scroll was saved).
  useLayoutEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    if (input) {
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }

    const viewport = viewportRef.current;
    if (!viewport) return;
    if (hasSavedScroll) {
      if (viewport.scrollTop !== scrollTop) {
        viewport.scrollTop = scrollTop;
        ignoredScrollTopRef.current = viewport.scrollTop;
      }
      return;
    }
    const targetId = initialActiveIdFor(items, filtered, selectedId, query);
    if (targetId !== null) {
      const optionEl = optionRefs.current.get(targetId);
      if (optionEl && scrollOptionIntoViewport(viewport, optionEl)) {
        ignoredScrollTopRef.current = viewport.scrollTop;
      }
    }
    // Intentionally runs on open transition only; subsequent query changes and
    // user scrolls manage viewport position directly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // If Tabster or Popper positioning runs a microtask after layout on open,
  // ensure focus lands in the search input rather than the surface container.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input && document.activeElement !== input) {
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  // Reveal the current selection when the user clears the filter back to empty.
  useLayoutEffect(() => {
    const targetId = pendingRevealIdRef.current;
    if (targetId === null) return;
    pendingRevealIdRef.current = null;
    const viewport = viewportRef.current;
    const optionEl = optionRefs.current.get(targetId);
    if (viewport && optionEl && scrollOptionIntoViewport(viewport, optionEl)) {
      ignoredScrollTopRef.current = viewport.scrollTop;
    }
  }, [query, viewportRef]);

  const handleQueryUpdate = (nextQuery: string) => {
    onQueryChange(nextQuery);
    const nextFiltered = filterSearchableMenuItems(items, nextQuery);
    if (nextQuery.trim() === '') {
      const nextActive = selectedId !== null && items.some(item => item.id === selectedId)
        ? selectedId
        : (nextFiltered[0]?.id ?? null);
      setActiveId(nextActive);
      pendingRevealIdRef.current = nextActive;
    } else {
      setActiveId(nextFiltered[0]?.id ?? null);
      pendingRevealIdRef.current = null;
      const viewport = viewportRef.current;
      if (viewport && viewport.scrollTop !== 0) {
        viewport.scrollTop = 0;
        ignoredScrollTopRef.current = 0;
      }
    }
  };

  const handleScroll = () => {
    const viewport = viewportRef.current;
    if (!viewport || !open) return;
    const currentTop = viewport.scrollTop;
    if (ignoredScrollTopRef.current !== null && currentTop === ignoredScrollTopRef.current) {
      ignoredScrollTopRef.current = null;
      return;
    }
    ignoredScrollTopRef.current = null;
    onScrollTopChange(currentTop);
  };

  const moveActive = (delta: 1 | -1) => {
    if (filtered.length === 0) return;
    const currentIndex = filtered.findIndex(item => item.id === resolvedActiveId);
    const nextIndex = currentIndex < 0
      ? (delta > 0 ? 0 : filtered.length - 1)
      : (currentIndex + delta + filtered.length) % filtered.length;
    const nextItem = filtered[nextIndex]!;
    setActiveId(nextItem.id);
    const viewport = viewportRef.current;
    const optionEl = optionRefs.current.get(nextItem.id);
    if (viewport && optionEl && scrollOptionIntoViewport(viewport, optionEl)) {
      onScrollTopChange(viewport.scrollTop);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered.find(item => item.id === resolvedActiveId);
      if (target) {
        onClose('select');
        onSelect(target);
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose('escape');
    } else if (event.key === 'Tab') {
      onClose('dismiss');
    }
  };

  const activeDescendant = resolvedActiveId !== null ? optionDomId(resolvedActiveId) : undefined;

  return <>
    <div className="floway-searchable-menu-search">
      <span aria-hidden className="floway-searchable-menu-search-icon">
        <Search16Regular />
      </span>
      <input
        aria-activedescendant={activeDescendant}
        aria-autocomplete="list"
        aria-controls={listboxId}
        aria-expanded={open}
        aria-label={searchAriaLabel}
        autoComplete="off"
        className="floway-searchable-menu-input"
        onChange={event => handleQueryUpdate(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        ref={inputRef}
        role="combobox"
        spellCheck={false}
        type="text"
        value={query}
      />
      {query !== '' && (
        <button
          aria-label={clearAriaLabel}
          className="floway-searchable-menu-clear"
          onClick={() => {
            handleQueryUpdate('');
            inputRef.current?.focus({ preventScroll: true });
          }}
          onMouseDown={event => event.preventDefault()}
          tabIndex={-1}
          type="button"
        >
          <FieldClearIcon />
        </button>
      )}
    </div>
    <div aria-hidden className="floway-searchable-menu-divider" />
    <div
      {...hostProps}
      aria-label={listAriaLabel}
      className={mergeClasses(hostProps.className, 'floway-searchable-menu-list')}
      id={listboxId}
      role="listbox"
    >
      <div
        className="floway-searchable-menu-viewport"
        onScroll={handleScroll}
        ref={viewportRef}
        style={viewportStyle}
      >
        <div className="floway-searchable-menu-content">
          {filtered.length === 0
            ? <div className="floway-searchable-menu-empty" role="status">{emptyLabel}</div>
            : filtered.map(item => {
                const isSelected = item.id === selectedId;
                const isActive = item.id === resolvedActiveId;
                return <div
                  aria-selected={isSelected}
                  className="floway-searchable-menu-item"
                  data-active={isActive ? 'true' : undefined}
                  id={optionDomId(item.id)}
                  key={item.id}
                  onClick={() => {
                    onClose('select');
                    onSelect(item);
                  }}
                  onMouseDown={event => event.preventDefault()}
                  onMouseMove={() => {
                    if (resolvedActiveId !== item.id) setActiveId(item.id);
                  }}
                  ref={node => registerOption(item.id, node)}
                  role="option"
                >
                  {item.icon !== undefined && (
                    <span aria-hidden className="floway-searchable-menu-item-icon">{item.icon}</span>
                  )}
                  <span className="floway-searchable-menu-item-label">{item.label}</span>
                </div>;
              })}
        </div>
      </div>
    </div>
  </>;
}

function SearchableMenuTrigger({
  measureRef,
  open,
  tooltipProps,
  triggerAriaLabel,
  triggerClassName,
  triggerLabel,
  triggerProps,
  triggerRef,
}: {
  measureRef: (node: HTMLElement | null) => void;
  open: boolean;
  tooltipProps: ReturnType<typeof useTruncation>['tooltipProps'];
  triggerAriaLabel: string;
  triggerClassName?: string | undefined;
  triggerLabel: string;
  triggerProps: PopoverTriggerChildProps;
  triggerRef: Ref<HTMLButtonElement>;
}) {
  const mergedRef = useMergedRefs(triggerRef, triggerProps.ref as Ref<HTMLButtonElement>);
  return <Tooltip
    {...tooltipProps}
    onVisibleChange={(event, data) => tooltipProps.onVisibleChange(event, { visible: !open && data.visible })}
    visible={!open && tooltipProps.visible}
  >
    <button
      {...triggerProps}
      aria-expanded={open}
      aria-haspopup="listbox"
      aria-label={triggerAriaLabel}
      className={mergeClasses('floway-breadcrumb-trigger', triggerClassName)}
      ref={mergedRef}
      type="button"
    >
      <span className="floway-breadcrumb-trigger-label" ref={measureRef}>{triggerLabel}</span>
      <span aria-hidden className="floway-breadcrumb-trigger-chevron">
        <ChevronDown16Regular />
      </span>
    </button>
  </Tooltip>;
}

export function SearchableMenuFlyout<T extends SearchableMenuItem>({
  clearAriaLabel,
  emptyLabel,
  hasSavedScroll,
  items,
  listAriaLabel,
  onQueryChange,
  onScrollTopChange,
  onSelect,
  placeholder,
  positioning = DEFAULT_POSITIONING,
  query,
  scrollTop,
  searchAriaLabel,
  selectedId,
  triggerAriaLabel,
  triggerClassName,
  triggerLabel,
}: {
  clearAriaLabel: string;
  emptyLabel: string;
  hasSavedScroll: boolean;
  items: readonly T[];
  listAriaLabel: string;
  onQueryChange: (query: string) => void;
  onScrollTopChange: (scrollTop: number) => void;
  onSelect: (item: T) => void;
  placeholder: string;
  positioning?: PositioningShorthand | undefined;
  query: string;
  scrollTop: number;
  searchAriaLabel: string;
  selectedId: string | null;
  triggerAriaLabel: string;
  triggerClassName?: string | undefined;
  triggerLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [openSession, setOpenSession] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { measureRef, tooltipProps } = useTruncation(triggerLabel, 'description');

  const close = useCallback((reason: 'escape' | 'select' | 'dismiss') => {
    setOpen(false);
    if (reason === 'escape') {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  return <Popover
    onOpenChange={(_, data) => {
      if (data.open && !open) setOpenSession(session => session + 1);
      setOpen(data.open);
    }}
    open={open}
    positioning={positioning}
  >
    <PopoverTrigger disableButtonEnhancement>
      {triggerProps => (
        <SearchableMenuTrigger
          measureRef={measureRef}
          open={open}
          tooltipProps={tooltipProps}
          triggerAriaLabel={triggerAriaLabel}
          triggerClassName={triggerClassName}
          triggerLabel={triggerLabel}
          triggerProps={triggerProps}
          triggerRef={triggerRef}
        />
      )}
    </PopoverTrigger>
    <PopoverSurface aria-label={listAriaLabel} className="floway-searchable-menu-surface">
      <SearchableMenuContent
        clearAriaLabel={clearAriaLabel}
        emptyLabel={emptyLabel}
        hasSavedScroll={hasSavedScroll}
        items={items}
        key={openSession}
        listAriaLabel={listAriaLabel}
        onClose={close}
        onQueryChange={onQueryChange}
        onScrollTopChange={onScrollTopChange}
        onSelect={onSelect}
        open={open}
        placeholder={placeholder}
        query={query}
        scrollTop={scrollTop}
        searchAriaLabel={searchAriaLabel}
        selectedId={selectedId}
      />
    </PopoverSurface>
  </Popover>;
}
