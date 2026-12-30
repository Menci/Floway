import { describe, expect, it } from 'vitest';

import { renderDecisionHostError } from '../../../../src/pipelines/decision/lib/errors.ts';

const decodeJson = (body: Uint8Array | null): unknown => {
  expect(body).toBeInstanceOf(Uint8Array);
  return JSON.parse(new TextDecoder().decode(body!));
};

describe('renderDecisionHostError', () => {
  it('answers a Gemini Decisions client in the Google RPC error envelope', () => {
    const render = renderDecisionHostError('gemini-decisions');

    const unauthorized = render({
      kind: 'authorization_failed',
      failure: { status: 401, reason: 'invalid_api_key', message: 'Invalid API key' },
    });
    expect(unauthorized['inbound.http.response'].head.status).toBe(401);
    expect(decodeJson(unauthorized['inbound.http.response'].body)).toEqual({
      error: { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' },
    });

    const panic = render({ kind: 'panic', error: new Error('decision boom') });
    expect(panic['inbound.http.response'].head.status).toBe(500);
    expect(decodeJson(panic['inbound.http.response'].body)).toMatchObject({
      error: { code: 500, message: 'decision boom', status: 'INTERNAL' },
    });
  });
});
