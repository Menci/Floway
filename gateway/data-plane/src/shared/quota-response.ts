import { USER_QUOTA_CODE, USER_QUOTA_MESSAGE } from '@floway-dev/gateway-repo';
import { rawError } from '@floway-dev/upstream';

export const quotaExceededResponse = (body?: (message: string) => unknown) => rawError(
  { status: 429, headers: [['content-type', 'application/json']] },
  {
    kind: 'json',
    value: body ? body(USER_QUOTA_MESSAGE) : {
      error: { message: USER_QUOTA_MESSAGE, type: 'insufficient_quota', code: USER_QUOTA_CODE },
    },
  },
);
