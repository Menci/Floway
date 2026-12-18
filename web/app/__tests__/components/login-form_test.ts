import { describe, expect, it } from 'vitest';

import { validateLoginForm } from '../../src/components/login-form';

describe('login validation', () => {
  it('allows zero-config default-admin login', () => {
    expect(validateLoginForm({ username: '', password: '' })).toEqual({});
  });

  it('rejects invalid usernames and missing passwords for named users', () => {
    expect(validateLoginForm({ username: 'bad name!', password: 'secret' })).toEqual({
      username: 'common.validation.usernamePattern',
    });
    expect(validateLoginForm({ username: 'alice', password: '' })).toEqual({
      password: 'common.validation.passwordRequired',
    });
    expect(validateLoginForm({ username: 'alice', password: 'x'.repeat(1025) })).toEqual({
      password: 'common.validation.passwordMax',
    });
  });
});
