import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import type { Quota } from '../../../src/components/user-quotas/data';
import { QuotaDialog } from '../../../src/components/user-quotas/dialog';
import { renderInApp } from '@floway-dev/web-winui/testing';

const existing: Quota = {
  id: 'quota-id', userId: 2, username: 'Alice', upstreamId: null, upstreamName: null,
  reset: { kind: 'manual' }, resetSourceName: null, resetDisplay: null, startsAt: 0, renewsAt: null,
  resetAvailable: true, waitingForReset: false, partialHistory: false, unpriced: false,
  limitUsd: '10', hardLimitUsd: '15', enforce: true, blocked: false, spentUsd: '3', ratio: '0.3', severity: 'brand',
};

const openDialog = (quota: Quota | null) => {
  const fetch = vi.fn(async () => Response.json({ id: existing.id }));
  vi.stubGlobal('fetch', fetch);
  renderInApp(<QuotaDialog quota={quota} options={{ users: [{ id: 2, username: 'Alice' }], upstreams: [] }}
    open onClose={vi.fn()} onSaved={vi.fn(async () => {})} />);
  return fetch;
};
const save = () => act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });
const hardLimit = () => screen.getByRole<HTMLInputElement>('textbox', { name: /Hard limit/ });

afterEach(() => vi.unstubAllGlobals());

test('focuses the first invalid field on each attempt to save', async () => {
  const fetch = openDialog(null);
  await save();
  expect(document.activeElement).toBe(screen.getByRole('combobox', { name: /User/ }));
  fireEvent.click(screen.getByRole('combobox', { name: /User/ }));
  const alice = screen.getByRole('option', { name: 'Alice' });
  fireEvent.pointerDown(alice);
  fireEvent.click(alice);
  await save();
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: /Quota amount/ }));
  expect(fetch).not.toHaveBeenCalled();
});

test('uses the quota amount as the default hard limit on creation', async () => {
  const fetch = openDialog(null);
  fireEvent.click(screen.getByRole('combobox', { name: /User/ }));
  const alice = screen.getByRole('option', { name: 'Alice' });
  fireEvent.pointerDown(alice);
  fireEvent.click(alice);
  fireEvent.change(screen.getByRole('textbox', { name: /Quota amount/ }), { target: { value: '10' } });
  expect(hardLimit().value).toBe('');
  expect(hardLimit().placeholder).toBe('10');
  await save();
  expect(fetch).toHaveBeenCalledWith('/api/user-quotas', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({ limitUsd: '10', enforce: true, hardLimitUsd: null, reset: { kind: 'month' }, userId: 2, upstreamId: null }),
  }));
});

test('validates decimal amounts without rounding and allows an equal hard limit', async () => {
  const fetch = openDialog(existing);
  expect(hardLimit().value).toBe('15');
  const amount = '999999999999999999.000000000001';
  fireEvent.change(screen.getByRole('textbox', { name: /Quota amount/ }), { target: { value: amount } });
  fireEvent.change(hardLimit(), { target: { value: '0' } });
  await save();
  expect(screen.getByText('Enter a positive amount with up to 12 decimal places.')).toBeTruthy();
  fireEvent.change(hardLimit(), { target: { value: '999999999999999999' } });
  await save();
  expect(screen.getByText('The hard limit must be at least the quota amount.')).toBeTruthy();
  expect(document.activeElement).toBe(hardLimit());
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(hardLimit(), { target: { value: amount } });
  await save();
  expect(fetch).toHaveBeenCalledWith('/api/user-quotas/quota-id', expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ limitUsd: amount, enforce: true, hardLimitUsd: amount, reset: existing.reset }),
  }));
});

test('disabling enforcement clears the saved hard limit', async () => {
  const fetch = openDialog(existing);
  fireEvent.click(screen.getByRole('switch', { name: 'Block new requests at the hard limit' }));
  expect(screen.queryByRole('textbox', { name: /Hard limit/ })).toBeNull();
  await save();
  expect(fetch).toHaveBeenCalledWith('/api/user-quotas/quota-id', expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ limitUsd: '10', enforce: false, hardLimitUsd: null, reset: existing.reset }),
  }));
});
