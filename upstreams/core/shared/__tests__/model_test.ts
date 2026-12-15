import { describe, expect, it } from 'vitest';

import { modelMatchesAliasKind, modelSupportsImageOutput } from '../src/model.ts';

describe('model image output helpers', () => {
  it('detects image output capability on image models and chat models declaring output image modality', () => {
    expect(modelSupportsImageOutput({
      kind: 'chat',
      chat: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
    })).toBe(true);

    expect(modelSupportsImageOutput({
      kind: 'chat',
      chat: { modalities: { input: ['text', 'image'], output: ['text'] } },
    })).toBe(false);

    expect(modelSupportsImageOutput({ kind: 'chat' })).toBe(false);
    expect(modelSupportsImageOutput({ kind: 'image' })).toBe(true);
    expect(modelSupportsImageOutput({ kind: 'embedding' })).toBe(false);
  });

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
