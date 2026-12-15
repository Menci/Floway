import { describe, expect, it } from 'vitest';

import { modelSupportsImageOutput } from '../src/model.ts';

describe('modelSupportsImageOutput', () => {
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
});
