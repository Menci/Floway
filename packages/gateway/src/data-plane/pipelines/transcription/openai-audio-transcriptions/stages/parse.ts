import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { multipartFile, readMultipartRequestBody } from '../../../common/lib/parse-body.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIAudioTranscriptionsPayload } from '@floway-dev/protocols/openai-audio';

const { defineStage } = gatewayFactsFor<'openaiAudioTranscriptions'>();

type ParsedAudioMultipart =
  | { readonly ok: true; readonly model: string; readonly payload: OpenAIAudioTranscriptionsPayload }
  | { readonly ok: false; readonly message: string; readonly model?: string };

const parseMultipartAudioRequest = async (
  headers: HttpHeaders,
  body: Uint8Array | null,
): Promise<ParsedAudioMultipart> => {
  const parsed = await readMultipartRequestBody(headers, body, 'OpenAI Audio Transcriptions');
  if (!parsed.ok) return { ok: false, message: parsed.error };
  const form = parsed.value;
  const model = form.get('model');
  if (typeof model !== 'string' || model.length === 0) {
    return { ok: false, message: 'OpenAI Audio Transcriptions request body must include a model field.' };
  }
  const files = form.getAll('file');
  if (files.length === 0 || files.some(value => typeof value === 'string')) {
    return { ok: false, model, message: 'OpenAI Audio Transcriptions request body must include a file upload.' };
  }
  const entries = await Promise.all([...form].map(async ([name, value]) => ({
    name,
    value: typeof value === 'string' ? value : await multipartFile(value),
  })));
  return { ok: true, model, payload: { entries } };
};

// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L714-L1040
export const parseOpenAIAudioTranscriptions = defineStage({
  name: 'openaiAudioTranscriptions.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<OpenAIAudioTranscriptionsPayload>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  async execute(facts, scope) {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    const parsed = await parseMultipartAudioRequest(rest['http.headers'], body);
    if (!parsed.ok) {
      if (parsed.model !== undefined) scope.services.dump?.requestedModel(parsed.model);
      scope.services.dump?.error('gateway');
      return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(parsed.message)) };
    }
    scope.services.dump?.requestedModel(parsed.model);
    return await scope.next({
      ...rest,
      requestedModel: parsed.model,
      payload: parsed.payload,
    });
  },
});
