import { createParseHttpStage } from '../../../common/index.ts';
import { parseOpenAIModelBody } from '../../../common/lib/openai-request.ts';
import { required } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIAudioSpeechPayload } from '@floway-dev/protocols/openai-audio';

export const parseOpenAIAudioSpeechHttpStage = createParseHttpStage(
  'gateway:openai-audio-speech:parse-http',
  {
    modelId: required<string>(),
    payload: required<OpenAIAudioSpeechPayload>(),
    stream: required<boolean>(),
  },
  body => {
    const parsed = parseOpenAIModelBody(body, 'OpenAI Audio Speech');
    if ('error' in parsed) return parsed;
    if (typeof parsed.payload.input !== 'string') {
      return { error: openaiErrorBody('OpenAI Audio Speech request body must include an input string.') };
    }
    const payload = parsed.payload as OpenAIAudioSpeechPayload;
    return { modelId: parsed.modelId, payload, stream: payload.stream_format === 'sse' };
  },
);
