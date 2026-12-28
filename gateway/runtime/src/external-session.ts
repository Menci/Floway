import { getEnvOptional } from '@floway-dev/platform';

const DEFAULT_TTL_HOURS = 168;
const HOUR_MS = 60 * 60 * 1000;

// How long a dashboard session of an externally bound user stays valid after
// sign-in. The provider is only consulted at sign-in, so this bounds how long
// someone it no longer admits keeps dashboard access. It is read independently
// of whether OIDC sign-in is enabled: turning sign-in off must not turn the
// remaining sessions into unlimited ones.
export const externalSessionTtlMs = (): number => {
  const raw = getEnvOptional('OIDC_SESSION_TTL_HOURS', '').trim();
  if (raw === '') return DEFAULT_TTL_HOURS * HOUR_MS;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error('OIDC_SESSION_TTL_HOURS must be a positive number of hours');
  return hours * HOUR_MS;
};
