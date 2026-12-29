import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ControlPlaneUser } from '../../../src/api/types';
import { UserDialog } from '../../../src/components/users/dialog';
import { i18n } from '../../../src/i18n';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { OutcomeToastProvider } from '@floway-dev/web-ui';
import { renderInApp } from '@floway-dev/web-winui/testing';

const user: ControlPlaneUser = {
  id: 2, username: 'operator', email: 'operator@example.com', isAdmin: false, externalIdentity: null, passkeyCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  preferences: { ...defaultUserPreferences },
};

afterEach(() => vi.unstubAllGlobals());

describe('user identity settings', () => {
  it.each(['create', 'edit'] as const)('saves %s identity, email, and group selection', async mode => {
    const fetch = vi.fn(async () => Response.json(user));
    vi.stubGlobal('fetch', fetch);
    const onSaved = vi.fn(async () => {});
    renderInApp(<OutcomeToastProvider><UserDialog
      {...(mode === 'create' ? { mode } : { mode, user, groupIds: [] })}
      actorId={1} groups={[]} onOpenChange={vi.fn()} onSaved={onSaved} open
    /></OutcomeToastProvider>);
    if (mode === 'create') {
      await act(async () => {
        fireEvent.change(screen.getByLabelText(i18n.t('directory.users.form.username')), { target: { value: 'operator' } });
        fireEvent.change(screen.getByLabelText(i18n.t('directory.users.form.email')), { target: { value: '  Operator@Example.COM  ' } });
        fireEvent.change(screen.getByLabelText(i18n.t('directory.users.form.password')), { target: { value: 'password' } });
      });
    }
    await act(async () => { screen.getByRole('button', { name: i18n.t(mode === 'create' ? 'directory.users.actions.create' : 'directory.users.actions.save') }).click(); });
    expect(onSaved).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(mode === 'create' ? '/api/users' : '/api/users/2', expect.objectContaining({
      method: mode === 'create' ? 'POST' : 'PATCH',
      body: JSON.stringify({ username: 'operator', email: 'operator@example.com', ...(mode === 'create' ? { password: 'password' } : {}), isAdmin: false, groupIds: [] }),
    }));
  });

  it('rejects an invalid email address before submitting', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    renderInApp(<OutcomeToastProvider><UserDialog mode="edit" user={user} groupIds={[]} actorId={1} groups={[]} onOpenChange={vi.fn()} onSaved={vi.fn(async () => {})} open /></OutcomeToastProvider>);
    await act(async () => {
      fireEvent.change(screen.getByLabelText(i18n.t('directory.users.form.email')), { target: { value: 'not-an-email' } });
      screen.getByRole('button', { name: i18n.t('directory.users.actions.save') }).click();
    });
    expect(screen.getByText(i18n.t('directory.users.validation.email'))).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('a new user without a group', () => {
  it('is warned to have no upstream until an administrator is chosen', async () => {
    renderInApp(<OutcomeToastProvider><UserDialog mode="create" actorId={1} groups={[]} onOpenChange={vi.fn()} onSaved={vi.fn(async () => {})} open /></OutcomeToastProvider>);
    const warning = () => screen.queryByText(i18n.t('directory.users.createdWithoutAccess'));
    expect(warning()).not.toBeNull();
    expect(screen.queryByText(/default api key/i)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: i18n.t('directory.users.form.administrator') })); });
    expect(warning()).toBeNull();
  });

  it('hides the username hint while a username validation error is shown', async () => {
    renderInApp(<OutcomeToastProvider><UserDialog mode="create" actorId={1} groups={[]} onOpenChange={vi.fn()} onSaved={vi.fn(async () => {})} open /></OutcomeToastProvider>);
    expect(screen.getByText(i18n.t('directory.users.form.usernameHint'))).toBeTruthy();
    await act(async () => {
      fireEvent.change(screen.getByLabelText(i18n.t('directory.users.form.username')), { target: { value: 'invalid user!' } });
      screen.getByRole('button', { name: i18n.t('directory.users.actions.create') }).click();
    });
    expect(screen.getByText(i18n.t('directory.users.validation.username'))).toBeTruthy();
    expect(screen.queryByText(i18n.t('directory.users.form.usernameHint'))).toBeNull();
  });
});
