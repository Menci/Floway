import { screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';

import { ApiDocsContent } from '../../../src/components/api-docs/content';
import { i18n } from '../../../src/i18n';
import { useAuthStore } from '../../../src/stores/auth-store';
import { defaultUserPreferences } from '@floway-dev/gateway-contracts';
import { stubLocalStorage } from '@floway-dev/web-lib/testing';
import { renderInApp } from '@floway-dev/web-winui/testing';

stubLocalStorage();

afterEach(() => {
  useAuthStore.getState().clear();
});

const primeUser = (isAdmin: boolean) => {
  useAuthStore.getState().primeFromLogin({
    token: 'session-token',
    user: {
      id: isAdmin ? 1 : 2,
      username: isAdmin ? 'admin' : 'operator',
      isAdmin,
      canViewPermissions: true,
      canViewUpstreams: true,
      hasExternalIdentity: false,
      preferences: { ...defaultUserPreferences },
    },
  });
};

describe('API Docs authentication prose', () => {
  it('folds the standard auth caveat into the section description for non-admins', () => {
    primeUser(false);
    renderInApp(<MemoryRouter><ApiDocsContent /></MemoryRouter>);

    expect(screen.getByText(text => text.includes(i18n.t('apiDocs.authentication.noteStandard')))).toBeTruthy();
    expect(screen.queryByText(text => text.includes(i18n.t('apiDocs.authentication.noteWithAdminKey')))).toBeNull();
    expect(screen.queryByText(text => text.includes('ADMIN_KEY'))).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('includes the ADMIN_KEY caveat for administrators without a permanent warning bar', () => {
    primeUser(true);
    renderInApp(<MemoryRouter><ApiDocsContent /></MemoryRouter>);

    expect(screen.getByText(text => text.includes(i18n.t('apiDocs.authentication.noteWithAdminKey')))).toBeTruthy();
    expect(screen.queryByText(text => text.includes(i18n.t('apiDocs.authentication.noteStandard')))).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
