import { describe, expect, it } from 'vitest';

import { modelMatchesAliasKind } from '../src/aliases.ts';

describe('modelMatchesAliasKind', () => {
  it('matches image-output chat models for image aliases while keeping other alias kinds exact', () => {
    const geminiImageChat = {
      kind: 'chat' as const,
      chat: { modalities: { input: ['text', 'image'] as const, output: ['text', 'image'] as const } },
    };
    const plainChat = {
      kind: 'chat' as const,
      chat: { modalities: { input: ['text'] as const, output: ['text'] as const } },
    };
    const pureImage = { kind: 'image' as const };

    expect(modelMatchesAliasKind(geminiImageChat, 'image')).toBe(true);
    expect(modelMatchesAliasKind(geminiImageChat, 'chat')).toBe(true);
    expect(modelMatchesAliasKind(plainChat, 'image')).toBe(false);
    expect(modelMatchesAliasKind(pureImage, 'image')).toBe(true);
    expect(modelMatchesAliasKind(pureImage, 'chat')).toBe(false);
  });
});
