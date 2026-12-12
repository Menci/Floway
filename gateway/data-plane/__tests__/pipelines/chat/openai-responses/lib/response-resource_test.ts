import { describe, expect, it } from 'vitest';

import {
  completeOpenAIResponsesEventResource,
  completeResponseResource,
  type ResponseResourceSources,
} from '../../../../../src/pipelines/chat/openai-responses/lib/response-resource.ts';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';

const makeUpstreamResult = (overrides: Partial<OpenAIResponsesResultEx> = {}): OpenAIResponsesResultEx => ({
  id: 'resp_floway_2',
  object: 'response',
  model: 'gpt-test',
  status: 'completed',
  output: [],
  error: null,
  incomplete_details: null,
  ...overrides,
});

const makeSources = (request: ResponseResourceSources['request'] = {}): ResponseResourceSources => ({
  request,
  createdAt: 1_700_000_000,
  stored: true,
});

describe('completeResponseResource', () => {
  it('echoes the client previous_response_id regardless of upstream null or upstream-owned IDs', () => {
    const withUpstreamNull = completeResponseResource(
      makeUpstreamResult({ previous_response_id: null }),
      makeSources({ previous_response_id: 'resp_floway_1' }),
      true,
    );
    expect(withUpstreamNull.previous_response_id).toBe('resp_floway_1');

    const withUpstreamId = completeResponseResource(
      makeUpstreamResult({ previous_response_id: 'resp_upstream_prev' }),
      makeSources({ previous_response_id: 'resp_floway_1' }),
      true,
    );
    expect(withUpstreamId.previous_response_id).toBe('resp_floway_1');

    const withoutClientId = completeResponseResource(
      makeUpstreamResult({ previous_response_id: 'resp_upstream_prev' }),
      makeSources(),
      true,
    );
    expect(withoutClientId.previous_response_id).toBeNull();
  });

  it('echoes the client previous_response_id on lifecycle stream events', () => {
    const event = completeOpenAIResponsesEventResource(
      {
        type: 'response.created',
        sequence_number: 0,
        response: makeUpstreamResult({ status: 'in_progress', previous_response_id: 'resp_upstream_prev' }),
      },
      makeSources({ previous_response_id: 'resp_floway_1' }),
    );
    expect(event.type).toBe('response.created');
    if (event.type === 'response.created') {
      expect(event.response.previous_response_id).toBe('resp_floway_1');
    }
  });
});
