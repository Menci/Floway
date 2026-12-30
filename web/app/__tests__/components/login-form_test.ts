import { describe, expect, it } from 'vitest';

import { validateLoginForm } from '../../src/components/login-form';

describe('login validation', () => {
  it('allows zero-config default-admin login, usernames, and email addresses', () => {
    expect(validateLoginForm({ username: '', password: '' })).toEqual({});
    expect(validateLoginForm({ username: 'alice', password: 'secret' })).toEqual({});
    expect(validateLoginForm({ username: '  Alice@Example.com  ', password: 'secret' })).toEqual({});
  });

  it('rejects invalid identifiers and missing or oversized passwords', () => {
    expect(validateLoginForm({ username: 'bad name!', password: 'secret' })).toEqual({
      username: 'common.validation.loginIdentifier',
    });
    expect(validateLoginForm({ username: 'alice@', password: 'secret' })).toEqual({
      username: 'common.validation.loginIdentifier',
    });
    expect(validateLoginForm({ username: `${'a'.repeat(245)}@example.com`, password: 'secret' })).toEqual({
      username: 'common.validation.loginIdentifier',
    });
    expect(validateLoginForm({ username: 'alice', password: '' })).toEqual({
      password: 'common.validation.passwordRequired',
    });
    expect(validateLoginForm({ username: 'alice@example.com', password: '' })).toEqual({
      password: 'common.validation.passwordRequired',
    });
    expect(validateLoginForm({ username: 'alice', password: 'x'.repeat(1025) })).toEqual({
      password: 'common.validation.passwordMax',
    });
  });
});
