import {
  decodeTargetStreamFrames,
  type ProtocolStreamError,
  type StreamResult,
} from '../common/decode-stream.ts';
import {
  openaiErrorPayloadMessage,
  type SseFrame,
  type SseReadableFrame,
} from '../common/index.ts';
import { isJsonObject, type JsonSpillSchema, type MaybeRaw, type TextValue } from '@floway-dev/json-shared';

// JSON payload accepted by POST /v1/images/generations. Field set follows
// OpenAI's reference for gpt-image-* and legacy dall-e-* (dall-e is
// retired but the union shape is harmless). Declared as an interface with
// a trailing index signature so future OpenAI additions flow through
// without a gateway-side reject while named fields keep their narrow
// types when accessed directly — the `T & Record<string, unknown>`
// intersection form would widen every typed field to `unknown` on read.
export interface OpenAIImagesGenerationsPayload {
  prompt: string;
  n?: MaybeRaw<number>;
  size?: string;
  quality?: string;
  output_format?: 'png' | 'jpeg' | 'webp';
  output_compression?: MaybeRaw<number>;
  background?: 'transparent' | 'opaque' | 'auto';
  moderation?: 'low' | 'auto';
  response_format?: 'url' | 'b64_json';
  stream?: boolean;
  partial_images?: MaybeRaw<number>;
  user?: string;
  [key: string]: unknown;
}

// POST /v1/images/edits accepts JSON references that point at a URL/data URL
// or an uploaded file.
// https://github.com/openai/openai-openapi/blob/a3276900e58b8b2a92e0cb087cd2e6e005f58458/openapi.yaml#L12558-L12620
// https://github.com/openai/openai-openapi/blob/a3276900e58b8b2a92e0cb087cd2e6e005f58458/openapi.yaml#L47542-L47673
export {
  serializeOpenAIImagesEditsJsonPayload,
  serializeOpenAIImagesEditsRequest,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesEditsSource,
} from './edits-request.ts';

export type OpenAIImageEditReference<TText extends TextValue = TextValue> =
  | { image_url: TText; file_id?: never; [key: string]: unknown }
  | { file_id: string; image_url?: never; [key: string]: unknown };

export const OPENAI_IMAGES_EDITS_PAYLOAD_SPILL_SCHEMA = {
  fields: {
    images: {
      items: {
        fields: {
          image_url: true,
        },
      },
    },
    mask: {
      fields: {
        image_url: true,
      },
    },
  },
} as const satisfies JsonSpillSchema;

// Official scalar response from POST /v1/images/generations and /v1/images/edits.
// https://github.com/openai/openai-openapi/blob/a3276900e58b8b2a92e0cb087cd2e6e005f58458/openapi.yaml
export interface OpenAIImage {
  b64_json?: string;
  url?: string;
  revised_prompt?: string;
  [key: string]: unknown;
}

export interface OpenAIImagesUsageTokensDetails {
  text_tokens: MaybeRaw<number>;
  image_tokens: MaybeRaw<number>;
  [key: string]: unknown;
}

export interface OpenAIImagesUsage {
  total_tokens: MaybeRaw<number>;
  input_tokens: MaybeRaw<number>;
  output_tokens: MaybeRaw<number>;
  input_tokens_details: OpenAIImagesUsageTokensDetails;
  output_tokens_details?: OpenAIImagesUsageTokensDetails;
  [key: string]: unknown;
}

interface OpenAIImagesResultBase {
  created: MaybeRaw<number>;
  data?: OpenAIImage[];
  background?: 'transparent' | 'opaque' | (string & {});
  output_format?: 'png' | 'webp' | 'jpeg' | (string & {});
  size?: string;
  quality?: string;
  [key: string]: unknown;
}

export interface OpenAIImagesResult extends OpenAIImagesResultBase {
  usage?: OpenAIImagesUsage;
}

// Sparse image usage reported by compatible providers and partial envelopes.
export interface OpenAIImagesUsageTokensDetailsEx {
  text_tokens?: MaybeRaw<number>;
  image_tokens?: MaybeRaw<number>;
  [key: string]: unknown;
}

export interface OpenAIImagesUsageEx {
  total_tokens?: MaybeRaw<number>;
  input_tokens?: MaybeRaw<number>;
  output_tokens?: MaybeRaw<number>;
  input_tokens_details?: OpenAIImagesUsageTokensDetailsEx;
  output_tokens_details?: OpenAIImagesUsageTokensDetailsEx;
  [key: string]: unknown;
}

export interface OpenAIImagesResultEx extends OpenAIImagesResultBase {
  usage?: OpenAIImagesUsageEx;
}

// Streaming SSE events emitted by POST /v1/images/generations and
// POST /v1/images/edits when `stream: true`. Generations and edits use
// distinct event prefixes (`image_generation.*` vs `image_edit.*`), so
// suffix predicates keep both endpoints on one open wire shape.
// https://developers.openai.com/api/reference/resources/images/methods/generate
export interface OpenAIImagesStreamEvent {
  type?: string;
  [key: string]: unknown;
}

export interface OpenAIImagesStreamItem {
  readonly frame: SseFrame;
  readonly event: OpenAIImagesStreamEvent;
}

export const isOpenAIImagesPartialImageEvent = (event: unknown): boolean =>
  isJsonObject(event)
  && typeof event.type === 'string'
  && event.type.endsWith('.partial_image');

export const isOpenAIImagesCompletedEvent = (event: unknown): boolean =>
  isJsonObject(event)
  && typeof event.type === 'string'
  && event.type.endsWith('.completed');

export const isOpenAIImagesErrorEvent = (event: unknown): boolean =>
  isJsonObject(event)
  && (
    event.type === 'error'
    || openaiErrorPayloadMessage(event) !== null
  );

export interface DecodeOpenAIImagesStreamOptions {
  readonly signal?: AbortSignal;
}

export const decodeOpenAIImagesStream = async function* <TTransportError>(
  frames: AsyncIterable<StreamResult<SseReadableFrame, TTransportError>>,
  options: DecodeOpenAIImagesStreamOptions = {},
): AsyncGenerator<StreamResult<OpenAIImagesStreamItem, ProtocolStreamError<TTransportError>>, void, void> {
  const { signal } = options;
  for await (const frame of decodeTargetStreamFrames<OpenAIImagesStreamEvent, TTransportError>(
    frames,
    {
      protocol: 'OpenAI Images',
      ...(signal === undefined ? {} : { signal }),
    },
  )) {
    if (!frame.ok) {
      yield frame;
      return;
    }
    if (frame.value.type === 'done') break;
    if (frame.value.type !== 'sse-json') continue;

    const event = frame.value.data;
    yield { ok: true, value: { frame: frame.value.frame, event } };
    if (isOpenAIImagesErrorEvent(event) || isOpenAIImagesCompletedEvent(event)) {
      return;
    }
  }

  if (signal?.aborted) {
    yield {
      ok: false,
      error: signal.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: signal.reason },
    };
    return;
  }
  yield {
    ok: false,
    error: {
      kind: 'incomplete',
      message: 'Image backend stream ended without a completed image.',
    },
  };
};

export {
  collectOpenAIImagesProtocolEventsToResult,
  createOpenAIImagesEventAccumulator,
  type OpenAIImagesEventAccumulator,
} from './to-result.ts';
export { openaiImagesProtocolFrameToSSEFrame } from './to-sse.ts';
