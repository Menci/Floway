import type { CopilotRuntime } from '../../../../runtime.ts';
import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { compressDataUrlImages } from '../lib/image-compression.ts';
import { targetSizeForOpenAIResponsesChat } from '../lib/image-size.ts';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesAssistantInputContent,
  OpenAIResponsesInputContent,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot, UpstreamPayload } from '@floway-dev/upstream';

const imageUrls = function* (input: readonly CanonicalOpenAIResponsesInputItem[]): Generator<string> {
  for (const item of input) {
    const parts = item.type === 'message'
      ? item.content
      : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part.type === 'input_image' && typeof part.image_url === 'string') yield part.image_url;
    }
  }
};

const rewriteInputContent = (
  part: OpenAIResponsesInputContent,
  compressed: ReadonlyMap<string, string>,
): OpenAIResponsesInputContent => {
  if (part.type !== 'input_image' || typeof part.image_url !== 'string') return part;
  const url = compressed.get(part.image_url);
  return url === undefined ? part : { ...part, image_url: url };
};

const rewriteAssistantContent = (
  part: OpenAIResponsesAssistantInputContent,
  compressed: ReadonlyMap<string, string>,
): OpenAIResponsesAssistantInputContent =>
  part.type === 'refusal' ? part : rewriteInputContent(part, compressed);

const rewriteInputItem = (
  item: CanonicalOpenAIResponsesInputItem,
  compressed: ReadonlyMap<string, string>,
): CanonicalOpenAIResponsesInputItem => {
  if (item.type === 'message' && Array.isArray(item.content)) {
    if (item.role === 'assistant') {
      const content = mapChanged(item.content, part => rewriteAssistantContent(part, compressed));
      return content === item.content ? item : { ...item, content };
    }
    const content = mapChanged(item.content, part => rewriteInputContent(part, compressed));
    return content === item.content ? item : { ...item, content };
  }
  if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output)) {
    const output = mapChanged(item.output, part => rewriteInputContent(part, compressed));
    return output === item.output ? item : { ...item, output };
  }
  return item;
};

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createResponsesCompressImages = <Op extends ResponsesOp>(
  name: string,
  runtime: CopilotRuntime,
) => copilotFactsFor<Op>().defineStage({
  name,
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<Op>>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<UpstreamPayload<Op>>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const compressed = await compressDataUrlImages(
      imageUrls(payload.input),
      targetSizeForOpenAIResponsesChat(facts.model.id),
      runtime.compressImage,
    );
    if (compressed.size === 0) return await scope.next(facts);
    const input = mapChanged(payload.input, item => rewriteInputItem(item, compressed));
    return await scope.next(input === payload.input ? facts : { ...facts, payload: { ...payload, input } });
  },
});
