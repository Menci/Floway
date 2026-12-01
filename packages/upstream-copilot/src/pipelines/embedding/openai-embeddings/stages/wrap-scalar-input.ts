import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

const copilotOpenAIEmbeddingsBody = <Body extends Record<string, unknown>>(body: Body): Body => {
  if (typeof body.input !== 'string') return body;

  // OpenAI-compatible clients may send scalar string input, but Copilot's
  // upstream /embeddings endpoint returns 400 unless text input is wrapped as
  // an array.
  // https://platform.openai.com/docs/api-reference/embeddings/create
  // https://github.com/ericc-ch/copilot-api/blob/0ea08febdd7e3e055b03dd298bf57e669500b5c1/src/services/copilot/create-embeddings.ts#L19-L21
  // https://github.com/BerriAI/litellm/blob/c8fb77f119ad69a80f5fde088efd3a1aa77f458b/litellm/proxy/proxy_server.py#L7826-L7839
  return { ...body, input: [body.input] };
};

const space = copilotFactsFor<'openaiEmbeddings'>();

export const wrapScalarInput = space.defineStage({
  name: 'copilot.openaiEmbeddings.wrapScalarInput',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiEmbeddings'>>() },
      provides: { payload: required<UpstreamPayload<'openaiEmbeddings'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const payload = copilotOpenAIEmbeddingsBody(facts.payload);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});
