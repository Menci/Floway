import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider, useLoaderData } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';

import type { ControlPlaneGroup, ControlPlaneUser, ControlPlaneUserDirectory } from '../../src/api/types';
import { i18n } from '../../src/i18n';
import DashboardAdminUsers, { shouldRevalidate } from '../../src/routes/dashboard-admin-users';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const groups: ControlPlaneGroup[] = [
  { id: 1, name: 'Platform', hue: 210, createdAt: '2026-10-01T00:00:00Z', deletedAt: null },
  { id: 2, name: 'Research', hue: 150, createdAt: '2026-10-01T00:00:00Z', deletedAt: null },
];
const user: ControlPlaneUser = { id: 1, username: 'frank', email: 'frank@example.com', isAdmin: true, externalIdentity: null, passkeyCount: 0, createdAt: '2026-10-01T00:00:00Z', preferences: { ...defaultUserPreferences } };
const memberships = [
  { groupId: 1, userId: 1, createdAt: '2026-10-10T09:30:00Z' },
  { groupId: 2, userId: 1, createdAt: '2026-10-12T10:00:00Z' },
];
const directory: ControlPlaneUserDirectory = { users: [user], groups, memberships, removedExternalUsers: [] };
const loaderData = { directory, error: null };

afterEach(() => {
  vi.restoreAllMocks();
  loaderData.directory = directory;
});

const renderPage = (entry = '/dashboard/admin/users') => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, this.hasAttribute('data-measure-group') ? 100 : this.hasAttribute('data-measure-overflow') ? 24 : 1000, 24);
  });
  const readStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = readStyle(element, pseudo);
    if (!element.hasAttribute('data-group-memberships')) return style;
    return new Proxy(style, {
      get: (target, prop) => {
        if (prop === 'columnGap') return '8px';
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });
  const loader = vi.fn(() => loaderData);
  const router = createMemoryRouter([{
    path: '/dashboard', element: <OutcomeToastProvider><Outlet context={{ user }} /></OutcomeToastProvider>, children: [{
      path: 'admin/users', loader, shouldRevalidate,
      Component: () => <DashboardAdminUsers loaderData={useLoaderData() as never} params={{}} matches={[] as never} />,
    }],
  }], { initialEntries: [entry] });
  const view = renderInApp(<RouterProvider router={router} />);
  return { ...view, loader, router };
};

test('opens a group deep link and keeps group selection in browser history', async () => {
  const { loader, router } = renderPage('/dashboard/admin/users?tab=groups&group=2');
  const selected = await screen.findByRole('option', { name: 'Research' });
  expect(selected.getAttribute('aria-selected')).toBe('true');
  await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'Platform' })); });
  await waitFor(() => expect(new URLSearchParams(router.state.location.search).get('group')).toBe('1'));
  await act(async () => { await router.navigate(-1); });
  expect(screen.getByRole('option', { name: 'Research' }).getAttribute('aria-selected')).toBe('true');
  expect(loader).toHaveBeenCalledOnce();
});

test('retains the complete directory and edit membership when refreshing it fails', async () => {
  const requested: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const path = new URL(String(input), 'http://localhost').pathname;
    requested.push(path);
    if (path === '/api/user-directory') return Response.json({ error: 'Directory unavailable' }, { status: 503 });
    throw new Error(`Unexpected request: ${path}`);
  });
  renderPage();
  await screen.findByRole('button', { name: 'frank' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh users and groups' })); });
  await screen.findByText('Directory unavailable');
  expect(screen.getByRole('link', { name: 'Platform' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Research' })).toBeTruthy();
  expect(requested).toEqual(['/api/user-directory']);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'frank' })); });
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('Platform');
  expect(dialog.textContent).toContain('Research');
});

test('keeps account dates visible and locks every editor during refresh', async () => {
  let finish!: (response: Response) => void;
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  renderPage();
  const name = await screen.findByRole<HTMLButtonElement>('button', { name: 'frank' });
  expect(screen.getByRole('columnheader', { name: 'Email' })).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Created' })).toBeTruthy();
  expect(screen.getByText('frank@example.com')).toBeTruthy();
  expect(screen.queryByRole('columnheader', { name: 'Role' })).toBeNull();
  expect(name.getAttribute('aria-description')).toBe(i18n.t('directory.users.role.admin'));
  const table = screen.getByRole('table');
  expect(screen.getAllByRole('columnheader').at(-1)?.textContent).toBe('');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh users and groups' })); });
  expect(name.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Edit user frank' }).disabled).toBe(true);
  fireEvent.click(name);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('table')).toBe(table);
  await act(async () => { finish(Response.json(loaderData.directory)); });
  await waitFor(() => expect(name.disabled).toBe(false));
});

test('keeps an open user editor paired with the group metadata it was opened with', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/user-directory') return Response.json({ ...directory, groups: [], memberships: [] });
    throw new Error(`Unexpected request: ${path}`);
  });
  renderPage();
  const name = await screen.findByRole('button', { name: 'frank' });
  const refresh = screen.getByRole('button', { name: 'Refresh users and groups' });
  const groupTab = screen.getByRole('tab', { name: /^Groups/ });
  await act(async () => { fireEvent.click(name); });
  expect(screen.getByRole('dialog').textContent).toContain('Research');
  await act(async () => { fireEvent.click(refresh); });
  await waitFor(() => expect(groupTab.textContent).toMatch(/0$/));
  expect(screen.getByRole('dialog').textContent).toContain('Platform');
  expect(screen.getByRole('dialog').textContent).toContain('Research');
});

test('names and finds the provider account of a single sign-on user, and withholds the password reset', async () => {
  loaderData.directory = { ...directory, users: [user, { ...user, id: 2, username: 'grace', email: null, isAdmin: false, externalIdentity: { providerUsername: 'grace@example.com' } }] };
  renderPage();

  const name = await screen.findByRole('button', { name: 'grace' });
  expect(name.getAttribute('aria-description')).toBe(i18n.t('directory.users.singleSignOn.description', { username: 'grace@example.com' }));
  expect(screen.getByRole('button', { name: i18n.t('directory.users.actions.manageCredentialsNamed', { name: 'frank' }) })).toBeTruthy();
  expect(screen.queryByRole('button', { name: i18n.t('directory.users.actions.manageCredentialsNamed', { name: 'grace' }) })).toBeNull();

  fireEvent.change(screen.getByRole('textbox', { name: i18n.t('directory.users.search') }), { target: { value: 'grace@' } });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'frank' })).toBeNull());
  expect(screen.getByRole('button', { name: 'grace' })).toBeTruthy();
});

test('releases the provider account of a deleted user after a confirmation', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => Response.json(String(input).endsWith('/api/user-directory') ? directory : { ok: true }));
  loaderData.directory = { ...directory, removedExternalUsers: [{ id: 7, username: 'heidi', email: 'heidi@example.com', providerUsername: 'heidi-sso', deletedAt: '2026-10-20T00:00:00Z' }] };
  renderPage();

  expect(await screen.findByText('heidi@example.com')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('directory.users.removed.releaseNamed', { name: 'heidi' }) }));
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: i18n.t('directory.users.removed.release') })); });
  expect(String(fetch.mock.calls[0]![0])).toMatch(/\/api\/users\/7\/external-identity$/);
  await waitFor(() => expect(screen.queryByText('heidi-sso')).toBeNull());
});

test('searches users by email as well as username', async () => {
  renderPage();
  await screen.findByRole('button', { name: 'frank' });
  fireEvent.change(screen.getByRole('textbox', { name: i18n.t('directory.users.search') }), { target: { value: 'frank@example' } });
  expect(screen.getByRole('button', { name: 'frank' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox', { name: i18n.t('directory.users.search') }), { target: { value: 'nobody@example' } });
  expect(screen.getByText(i18n.t('directory.users.noMatches'))).toBeTruthy();
});
