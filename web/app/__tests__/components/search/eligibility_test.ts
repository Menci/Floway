import { describe, expect, it } from 'vitest';

import type { UpstreamRecord } from '../../../src/api/types';
import { eligibleSearchUpstreams } from '../../../src/components/search/eligibility';
import { catalogModel } from '../../api/model-fixture';

describe('OpenAI search passthrough eligibility', () => {
  it('keeps only enabled ChatGPT or Custom upstreams with text-chat generation models', () => {
    const upstreams = [
      { id: 'chatgpt', kind: 'chatgpt', enabled: true },
      { id: 'custom-disabled', kind: 'custom', enabled: false },
      { id: 'custom-image-only', kind: 'custom', enabled: true },
      { id: 'ollama', kind: 'ollama', enabled: true },
    ] as UpstreamRecord[];
    const models = [
      catalogModel('gpt-5', { upstreams: ['chatgpt'] }),
      catalogModel('image-only-output', {
        upstreams: ['custom-image-only'],
        endpoints: { geminiGenerateContent: {} },
        generation: { modalities: { input: ['text'], output: ['image'] } },
      }),
    ];

    expect(eligibleSearchUpstreams(upstreams, models).map(upstream => upstream.id)).toEqual(['chatgpt']);
  });
});
