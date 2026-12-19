import { describe, expect, test } from 'vitest';

import {
  assertChatGPTUpstreamRecord,
  patchChatGPTIdentityMetadata,
  readChatGPTUpstreamSnapshotConfig,
  type ChatGPTUpstreamConfig,
} from '../src/config.ts';
import { toUpstreamSnapshot, type UpstreamRecord } from '@floway-dev/upstream';

const goodAccount = { email: 'a@b.com', chatgptAccountId: 'a', chatgptUserId: 'u', planType: 'plus' };
const good: ChatGPTUpstreamConfig = { accounts: [goodAccount] };

const wrap = (config: unknown): UpstreamRecord => ({
  id: 'up', kind: 'chatgpt', name: 'n', enabled: true, usageRefreshIntervalMinutes: 0, sortOrder: 0,
  createdAt: '', updatedAt: '', config: config as UpstreamRecord['config'], state: null,
  optionOverrides: {}, disabledPublicModelIds: [], proxyFallbackList: [], modelPrefix: null, hue: 210,
});

describe('assertChatGPTUpstreamRecord (config validation)', () => {
  test('accepts complete identity or explicitly null identity fields', () => {
    expect(() => assertChatGPTUpstreamRecord(wrap(good))).not.toThrow();
    expect(() => assertChatGPTUpstreamRecord(wrap({
      accounts: [{ email: null, chatgptAccountId: null, chatgptUserId: null, planType: null }],
    }))).not.toThrow();
  });
  test.each([
    ['account id missing', { accounts: [{ ...goodAccount, chatgptAccountId: undefined }] }],
    ['multiple accounts (v1 invariant)', { accounts: [goodAccount, { ...goodAccount, chatgptAccountId: 'b' }] }],
  ])('rejects %s', (_label, value) => {
    expect(() => assertChatGPTUpstreamRecord(wrap(value))).toThrow();
  });
});

describe('patchChatGPTIdentityMetadata', () => {
  test('preserves a null account ID and rejects account ID changes', () => {
    const withoutAccountId: ChatGPTUpstreamConfig = {
      accounts: [{ ...goodAccount, chatgptAccountId: null }],
    };
    expect(patchChatGPTIdentityMetadata(withoutAccountId, {
      accounts: [{ chatgptAccountId: null, email: null }],
    }).accounts[0].chatgptAccountId).toBeNull();
    expect(() => patchChatGPTIdentityMetadata(withoutAccountId, {
      accounts: [{ chatgptAccountId: 'other' }],
    })).toThrow();
    expect(() => patchChatGPTIdentityMetadata(good, {
      accounts: [{ chatgptAccountId: null }],
    })).toThrow();
  });

  test.each([
    ['unknown account field', { accounts: [{ refresh_token: 'secret' }] }],
  ])('rejects %s', (_label, patch) => {
    expect(() => patchChatGPTIdentityMetadata(good, patch)).toThrow();
  });
});

describe('readChatGPTUpstreamSnapshotConfig', () => {
  test('memoizes config validation per UpstreamSnapshot via WeakMap', () => {
    let accountsReads = 0;
    const instrumentedConfig = Object.defineProperty({}, 'accounts', {
      enumerable: true,
      get: () => {
        accountsReads += 1;
        return [goodAccount];
      },
    });
    const snapshot = toUpstreamSnapshot({ ...wrap(instrumentedConfig), version: 1 });

    const first = readChatGPTUpstreamSnapshotConfig(snapshot);
    const readsAfterFirst = accountsReads;
    const second = readChatGPTUpstreamSnapshotConfig(snapshot);

    expect(readsAfterFirst).toBeGreaterThan(0);
    expect(accountsReads).toBe(readsAfterFirst);
    expect(second).toBe(first);

    const wrongKind = toUpstreamSnapshot({ ...wrap(good), kind: 'custom', version: 1 });
    expect(() => readChatGPTUpstreamSnapshotConfig(wrongKind)).toThrow(TypeError);
  });
});
