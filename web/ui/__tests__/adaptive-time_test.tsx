import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdaptiveTime } from '../src/adaptive-time';
import { dateTime, shortDate } from '@floway-dev/web-lib';
import { renderInApp } from '@floway-dev/web-winui/testing';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');

describe('AdaptiveTime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders relative text within 30 days, falls back to shortDate past 30 days, and attaches exact dateTime description tooltips', () => {
    const recent = new Date(NOW - 2 * 3_600_000).toISOString();
    const older = new Date(NOW - 45 * 86_400_000).toISOString();

    renderInApp(
      <>
        <AdaptiveTime value={recent} />
        <AdaptiveTime format={({ text }) => `Created ${text}`} value={older} />
      </>,
    );

    const recentEl = screen.getByText('2 hours ago');
    expect(recentEl.tagName).toBe('TIME');
    expect(recentEl.getAttribute('datetime')).toBe(recent);
    expect(recentEl.getAttribute('tabindex')).toBe('0');
    const recentTooltipId = recentEl.getAttribute('aria-describedby');
    expect(recentTooltipId).toBeTruthy();
    expect(document.getElementById(recentTooltipId!)?.textContent).toBe(dateTime(recent, 'en'));

    const olderEl = screen.getByText(`Created ${shortDate(older, 'en')}`);
    expect(olderEl.getAttribute('datetime')).toBe(older);
    const olderTooltipId = olderEl.getAttribute('aria-describedby');
    expect(olderTooltipId).toBeTruthy();
    expect(document.getElementById(olderTooltipId!)?.textContent).toBe(dateTime(older, 'en'));
  });

  it('supports unfocusable and tooltip-less rendering for listbox options and custom containers', () => {
    const future = NOW + 3 * 3_600_000;
    renderInApp(
      <>
        <AdaptiveTime direction="any" focusable={false} style="narrow" value={future} />
        <AdaptiveTime tooltip={false} value={NOW - 120_000} />
      </>,
    );

    const futureEl = screen.getByText('in 3h');
    expect(futureEl.hasAttribute('tabindex')).toBe(false);
    expect(futureEl.getAttribute('aria-describedby')).toBeTruthy();

    const plainEl = screen.getByText('2 minutes ago');
    expect(plainEl.hasAttribute('tabindex')).toBe(false);
    expect(plainEl.getAttribute('aria-describedby')).toBeNull();
  });
});
