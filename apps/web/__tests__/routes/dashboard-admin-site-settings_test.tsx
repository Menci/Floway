import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { getAutoReviewPreview } from '../../src/api/site-settings';
import { OutcomeToastProvider } from '../../src/components/ui/outcome-toast';
import DashboardAdminSiteSettings from '../../src/routes/dashboard-admin-site-settings';
import { useSiteSettingsStore } from '../../src/stores/site-settings-store';
import { renderInApp } from '../render';
import { DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS } from '@floway-dev/agent-setup/browser';

beforeEach(() => useSiteSettingsStore.setState({ siteName: null, loaded: false }));
afterEach(() => vi.unstubAllGlobals());

const renderPage = (siteName: string | null, preview: Awaited<ReturnType<typeof getAutoReviewPreview>> = { data: { slugs: ['codex-auto-review'] } }) => {
  const loaderData = { siteName, codexAutoReviewFallbacks: DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS, error: null, preview };
  return renderInApp(<RouterProvider router={createMemoryRouter([
    {
      path: '/',
      Component: () => <OutcomeToastProvider><Outlet /></OutcomeToastProvider>,
      children: [{
        index: true,
        Component: () => <DashboardAdminSiteSettings
          loaderData={loaderData}
          matches={[] as never}
          params={{}}
        />,
      }],
    },
  ], { initialEntries: ['/'] })} />);
};

it('renders the stored name and saves a trimmed replacement into the shared store', async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return Response.json({ site_name: 'Team Gateway', codex_auto_review_fallbacks: DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS });
  }));
  const view = renderPage('Old Name');

  const input = view.container.querySelector('input')!;
  expect(input.value).toBe('Old Name');
  expect(input.placeholder).toBe('Floway');

  fireEvent.change(input, { target: { value: '  Team Gateway  ' } });
  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  await waitFor(() => expect(useSiteSettingsStore.getState().siteName).toBe('Team Gateway'));
  expect(new URL(requests[0]!.url, 'http://localhost').pathname).toBe('/api/site-settings/config');
  expect(JSON.parse(String(requests[0]!.init?.body))).toEqual({ site_name: 'Team Gateway' });
});

it('reports a failed save instead of clearing the field', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status: 500 })));
  const view = renderPage('Old Name');

  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });

  expect(await screen.findByText('Unavailable')).toBeTruthy();
  expect(view.container.querySelector('input')!.value).toBe('Old Name');
  expect(useSiteSettingsStore.getState().siteName).toBeNull();
});

it('shows the Codex fallback when the automatic reviewer is absent', () => {
  renderPage(null, { data: { slugs: [] } });
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('button', { name: 'Codex auto-review model' }).getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('No match in your catalog. Codex chooses.')).toBeTruthy();
});

it('keeps site settings editable when the preview fails', () => {
  renderPage(null, { error: { status: 502, message: 'Catalog unavailable' } });
  expect(screen.getByText('Preview unavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Codex auto-review model' }));
  expect(screen.getByText('Catalog unavailable')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save' }).getAttribute('disabled')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }));
  expect(screen.getByText('Codex chooses')).toBeTruthy();
  expect(screen.queryByText('Catalog unavailable')).toBeNull();
});

it('adds, edits, reorders and removes fallback rules while keeping preview and focus in sync', async () => {
  const bodies: unknown[] = [];
  const preview = { data: { slugs: ['reviewX2', 'review.2', 'gpt-5.6-luna'] } };
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return Response.json({ site_name: 'Concurrent rename', ...body });
  }));
  renderPage('Old name', preview);
  const title = 'Codex auto-review model';
  fireEvent.click(screen.getByRole('button', { name: title }));
  const editor = screen.getByRole('list', { name: 'Matching rules' });
  const rule = (number: number) => within(editor).getByRole<HTMLInputElement>('textbox', { name: `Rule ${number}` });
  const add = screen.getByRole('button', { name: 'Add rule' });
  const exact = String.raw`^review\.2$`;
  expect(rule(1).value).toBe('codex-auto-review');
  expect(screen.queryByRole('button', { name: 'Reorder rule 1' })).toBeNull();
  fireEvent.change(rule(1), { target: { value: exact } });
  expect(screen.getByText('review.2 (your catalog)')).toBeTruthy();
  fireEvent.click(add);
  expect(document.activeElement).toBe(rule(2));
  expect(rule(2).placeholder).toBe('gpt-.*-luna');
  fireEvent.change(rule(2), { target: { value: 'gpt-.*-luna' } });
  expect(screen.getByText('review.2 (your catalog)')).toBeTruthy();

  const grip = screen.getByRole('button', { name: 'Reorder rule 2' });
  grip.focus();
  fireEvent.keyDown(grip, { key: 'ArrowUp', altKey: true, shiftKey: true });
  expect(rule(1).value).toBe('gpt-.*-luna');
  expect(screen.getByText('gpt-5.6-luna (your catalog)')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Reorder rule 1' })).toBe(grip);
  expect(document.activeElement).toBe(grip);
  fireEvent.keyDown(grip, { key: 'ArrowDown', altKey: true, shiftKey: true });
  expect(rule(2).value).toBe('gpt-.*-luna');
  expect(document.activeElement).toBe(grip);
  expect(screen.getByText('review.2 (your catalog)')).toBeTruthy();

  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });
  expect(bodies).toEqual([{ codex_auto_review_fallbacks: [exact, 'gpt-.*-luna'] }]);
  expect(screen.getByText('review.2 (your catalog)')).toBeTruthy();
  expect(screen.getByDisplayValue('Concurrent rename')).toBeTruthy();
  expect(rule(1).value).toBe(exact);
  expect(rule(2).value).toBe('gpt-.*-luna');

  fireEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }));
  await waitFor(() => expect(document.activeElement).toBe(rule(1)));
  expect(rule(1).value).toBe('gpt-.*-luna');
  fireEvent.click(screen.getByRole('button', { name: 'Remove rule 1' }));
  expect(document.activeElement).toBe(add);
  expect(screen.queryByRole('list', { name: 'Matching rules' })).toBeNull();
  expect(screen.getByText('Without rules, Codex chooses the reviewer for every caller.')).toBeTruthy();
  expect(screen.getByText('Codex chooses')).toBeTruthy();
  await act(async () => { screen.getByRole('button', { name: 'Save' }).click(); });
  expect(bodies).toEqual([{ codex_auto_review_fallbacks: [exact, 'gpt-.*-luna'] }, { codex_auto_review_fallbacks: [] }]);
});

it('marks the invalid rule, hides the stale preview, and blocks saving', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  renderPage(null);
  const title = 'Codex auto-review model';
  expect(screen.getByText('codex-auto-review (your catalog)')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: title }));
  fireEvent.click(screen.getByRole('button', { name: 'Add rule' }));
  const editor = screen.getByRole('textbox', { name: 'Rule 2' });
  expect(screen.queryByText('Enter a regular expression or remove this rule.')).toBeNull();
  fireEvent.blur(editor);
  expect(screen.getByText('Enter a regular expression or remove this rule.')).toBeTruthy();
  fireEvent.change(editor, { target: { value: '[' } });
  expect(editor.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByRole('textbox', { name: 'Rule 1' }).getAttribute('aria-invalid')).not.toBe('true');
  expect(screen.getByText('Enter a valid regular expression.')).toBeTruthy();
  expect(screen.getByText('Enter valid rules to preview')).toBeTruthy();
  expect(screen.queryByText('codex-auto-review (your catalog)')).toBeNull();
  expect(screen.getByRole('button', { name: 'Save' }).getAttribute('aria-disabled')).toBe('true');
  await act(async () => { fireEvent.submit(editor.closest('form')!); });
  expect(fetchMock).not.toHaveBeenCalled();
});
