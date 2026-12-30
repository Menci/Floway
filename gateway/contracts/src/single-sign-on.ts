export const SINGLE_SIGN_ON_PROVIDER_NAME_MAX_LENGTH = 64;
export const SINGLE_SIGN_ON_SESSION_MAX_HOURS = 365 * 24;
export const SINGLE_SIGN_ON_ERROR_PARAM = 'sso_error';

export const hasOpenIdScope = (scopes: string): boolean => scopes.trim().split(/\s+/).includes('openid');
