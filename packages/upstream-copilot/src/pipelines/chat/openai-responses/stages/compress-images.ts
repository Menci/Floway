import { defineCopilotOpFacts, type CopilotOpRequestFacts } from '../../../dispatch.ts';
import { memoizedDataUrlCompressor } from '../../common/image-compression.ts';
import { targetSizeForOpenAIResponsesChat } from '../../common/image-size.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesAssistantInputContent,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputImage,
  OpenAIResponsesOutputRefusal,
  OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';
import { isBase64ImageDataUrl, type UpstreamResponseFacts, type UpstreamServices } from '@floway-dev/upstream';

// A single client request can reach this boundary more than once — a
// fallback candidate attempt, or another turn of the OpenAI Responses server-tool
// shim's loop — carrying the same nested image part. Remember the exact
// generated URL on that request-owned object so the repeat neither
// re-encodes a lossy WebP nor mistakes an unrelated client WebP for our
// output. The non-enumerable property stays off the wire and does not
// cross an object-spread/JSON ownership boundary.
const compressedImageUrl = Symbol('compressedImageUrl');
type CompressibleImagePart = OpenAIResponsesInputImage & { image_url: string; [compressedImageUrl]?: string };

const compressInlineImagesInInput = async (
  input: CanonicalOpenAIResponsesInputItem[],
  modelId: string,
  imageProcessor?: ImageProcessor,
): Promise<CanonicalOpenAIResponsesInputItem[]> => {
  const targets: Array<{ part: CompressibleImagePart; imageUrl: string }> = [];
  for (const item of input) {
    const parts = item.type === 'message'
      ? item.content
      : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (part.type !== 'input_image' || typeof part.image_url !== 'string') continue;
      const imagePart = part as CompressibleImagePart;
      if (imagePart[compressedImageUrl] === imagePart.image_url || !isBase64ImageDataUrl(imagePart.image_url)) continue;
      targets.push({ part: imagePart, imageUrl: imagePart.image_url });
    }
  }

  if (targets.length === 0) return input;

  const compress = memoizedDataUrlCompressor(targetSizeForOpenAIResponsesChat(modelId), imageProcessor);
  const compressedUrls = new Map<CompressibleImagePart, string>();
  await Promise.all(
    targets.map(async target => {
      compressedUrls.set(target.part, await compress(target.imageUrl));
    }),
  );
  const hasCompressedImage = (
    part: OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal | OpenAIResponsesAssistantInputContent,
  ): part is CompressibleImagePart =>
    part.type === 'input_image' && compressedUrls.has(part as CompressibleImagePart);
  const rewriteImage = (part: CompressibleImagePart): CompressibleImagePart => {
    const imageUrl = compressedUrls.get(part);
    if (imageUrl === undefined) throw new Error('Missing compressed OpenAI Responses image URL');
    const rewritten: CompressibleImagePart = { ...part, image_url: imageUrl };
    Object.defineProperty(rewritten, compressedImageUrl, {
      configurable: true,
      value: imageUrl,
      writable: true,
    });
    return rewritten;
  };
  const rewriteParts = <TPart extends OpenAIResponsesInputContent | OpenAIResponsesOutputRefusal | OpenAIResponsesToolOutputContent>(
    parts: TPart[],
  ): TPart[] =>
    parts.map(part => (hasCompressedImage(part) ? rewriteImage(part) as TPart : part));

  return input.map(item => {
    if (item.type === 'message' && Array.isArray(item.content)) {
      return item.content.some(hasCompressedImage)
        ? { ...item, content: rewriteParts(item.content) } as CanonicalOpenAIResponsesInputItem
        : item;
    }
    if ((item.type === 'function_call_output' || item.type === 'custom_tool_call_output') && Array.isArray(item.output)) {
      return item.output.some(hasCompressedImage)
        ? { ...item, output: rewriteParts(item.output) }
        : item;
    }
    return item;
  });
};

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

// Recompresses every inline base64 image in the outgoing OpenAI Responses payload to
// WebP before the Copilot upstream call. Images appear both as `input_image`
// parts inside message content and inside function/custom tool outputs
// (multimodal tool results, e.g. a screenshot tool). Remote https and file-id
// references are left untouched.
export const createCompressImagesStage = <Op extends ResponsesOp>(
  op: Op,
): Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineCopilotOpFacts<Op>();
  return space.defineStage({
    name: `copilot:${op}:compress-images`,
    through: {
      request: {
        needs: { payload: required, model: required },
        provides: { payload: required },
      },
    },
    execute: async (facts, scope) => {
      // Finish this nested activation before starting the upstream call. Its
      // request-local memoizer keys are the full source data URLs, which can be
      // several megabytes each and must not stay live for the response stream.
      const input = await compressInlineImagesInInput(
        facts.payload.input,
        facts.model.id,
        scope.services.imageProcessor,
      );
      return await scope.next(
        input === facts.payload.input
          ? facts
          : { ...facts, payload: { ...facts.payload, input } },
      );
    },
  });
};
