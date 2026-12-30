import type { TFunction } from '../../i18n/translation';
import type { DumpErrorMeta, DumpMetadata } from '@floway-dev/gateway-contracts';

export type RequestSeverity = 'success' | 'warning' | 'error';

export const requestSeverity = (
  status: number | null,
  error: DumpErrorMeta | null,
  clientDisconnected = false,
): RequestSeverity => {
  if (status === null || error !== null || status >= 500) return 'error';
  if (status >= 400 || clientDisconnected) return 'warning';
  return 'success';
};

// The status joins the label only where the caller has nowhere else to carry
// it. The detail panel renders an HttpStatusBadge beside the label, so it omits
// the argument and gets the bare kind.
export const errorLabel = (error: DumpErrorMeta | null, t: TFunction, status?: number | null): string | null => {
  if (!error) return null;
  if (error.kind === 'failed') return error.reason;
  const hasStatus = status != null && status > 0;
  if (error.kind === 'upstream') {
    return hasStatus
      ? t('requests.errors.upstreamWithStatus', { status: String(status) })
      : t('requests.errors.upstream');
  }
  return hasStatus
    ? t('requests.errors.gatewayWithStatus', { status: String(status) })
    : t('requests.errors.gateway');
};

export const totalTokens = (meta: DumpMetadata): number | null => {
  if (meta.inputTokens === null && meta.outputTokens === null) return null;
  return (meta.inputTokens ?? 0) + (meta.outputTokens ?? 0);
};
