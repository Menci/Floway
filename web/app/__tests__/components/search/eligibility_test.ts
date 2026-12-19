import { describe, expect, it } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { eligibleSearchUpstreams, servesChatFor } from '../../../src/components/search/eligibility';
import { catalogModel } from '../../api/model-fixture';

describe('OpenAI search passthrough eligibility', () => {
  it('keeps only enabled ChatGPT or Custom upstreams with text-chat generation models', () => {
    const upstreams = [
      { id: 'chatgpt', kind: 'chatgpt', enabled: true },
      { id: 'custom-disabled', kind: 'custom', enabled: false },
      { id: 'custom-image-only', kind: 'custom', enabled: true },
      { id: 'custom-image-endpoint', kind: 'custom', enabled: true },
      { id: 'custom-completions-only', kind: 'custom', enabled: true },
      { id: 'custom-multimodal', kind: 'custom', enabled: true },
      { id: 'ollama', kind: 'ollama', enabled: true },
    ] as UpstreamRecord[];
    const models = [
      catalogModel('gpt-5', { upstreams: ['chatgpt'] }),
      catalogModel('image-only-output', {
        upstreams: ['custom-image-only'],
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: { input: ['text'], output: ['image'] } },
      }),
      catalogModel('gpt-image-1', {
        upstreams: ['custom-image-endpoint'],
        endpoints: { openaiImagesGenerations: {} },
      }),
      catalogModel('legacy-completions', {
        upstreams: ['custom-completions-only'],
        endpoints: { openaiCompletions: {} },
      }),
      catalogModel('gemini-image-chat', {
        upstreams: ['custom-multimodal'],
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
      }),
    ];

    expect(servesChatFor(models[0]!, 'chatgpt')).toBe(true);
    expect(servesChatFor(models[1]!, 'custom-image-only')).toBe(false);
    expect(servesChatFor(models[2]!, 'custom-image-endpoint')).toBe(false);
    expect(servesChatFor(models[3]!, 'custom-completions-only')).toBe(false);
    expect(servesChatFor(models[4]!, 'custom-multimodal')).toBe(true);
    expect(eligibleSearchUpstreams(upstreams, models).map(upstream => upstream.id)).toEqual(['chatgpt', 'custom-multimodal']);
  });
});
