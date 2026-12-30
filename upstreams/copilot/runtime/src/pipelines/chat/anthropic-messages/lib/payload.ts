import { stripClaudeDateSuffix } from '../../../../model-name.ts';
import { memoizedBase64Compressor } from '../../common/lib/image-compression.ts';
import {
  isTextValue,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import { fitWithin, type ImageProcessor, type ImageSizeCalculator, type SizeCaps } from '@floway-dev/platform';
import {
  PROMPT_TOO_LONG_MESSAGE,
  type AnthropicMessagesAssistantInputContentBlock,
  type AnthropicMessagesImageBlock,
  type AnthropicMessagesInputContentBlock,
  type AnthropicMessagesMessage,
  type AnthropicMessagesPayload,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesTextBlockParam,
  type AnthropicMessagesThinkingDisplay,
  type AnthropicMessagesUserContentBlock,
} from '@floway-dev/protocols/anthropic-messages';
import {
  formatBufferedBodySnippet,
  type ProtocolOperationError,
} from '@floway-dev/upstream';

// Per-model image caps for Claude on Copilot, matching Anthropic's vision
// resolution tiers: Claude >= 4.7 across all families samples on the
// high-resolution tier (up to 4,784 visual tokens within a 2576px long edge,
// conservatively bounded at ~3.59 MP to account for 28px patch padding); older
// Claude models use the standard tier (1,568 visual tokens / 1568px, ~1.18 MP).
// References:
// - https://platform.claude.com/docs/en/build-with-claude/vision#evaluate-image-size
// - https://platform.claude.com/docs/en/build-with-claude/vision-coordinates#how-claude-resizes-and-pads-images
const STANDARD_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 1568, maxArea: 1_176_000 };
const HIGH_RES_CLAUDE_CAPS: SizeCaps = { maxLongEdge: 2576, maxArea: 3_588_000 };

// Accepts both dash-normalized public IDs (`claude-opus-4-7`, `claude-opus-4-8`),
// dotted raw IDs (`claude-opus-4.7-high`), and whole-number releases
// (`claude-opus-5`, `claude-sonnet-5`). Bounding the optional minor group to
// 1-3 digits prevents an embedded YYYYMMDD release date from reading as a minor.
const CLAUDE_VERSION_PATTERN = /^claude-[a-z]+-(\d+)(?:[.-](\d{1,3}))?(?=-|$)/;

const parseClaudeVersion = (modelId: string): {
  readonly major: number;
  readonly minor: number;
} | null => {
  const match = CLAUDE_VERSION_PATTERN.exec(stripClaudeDateSuffix(modelId));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
  };
};

const isVersionAtLeast = (
  version: { readonly major: number; readonly minor: number } | null,
  major: number,
  minor: number,
): boolean =>
  version !== null && (version.major > major || (version.major === major && version.minor >= minor));

export const claudeImageCaps = (upstreamModelId: string): SizeCaps =>
  isVersionAtLeast(parseClaudeVersion(upstreamModelId), 4, 7)
    ? HIGH_RES_CLAUDE_CAPS
    : STANDARD_CLAUDE_CAPS;

const collectImageBlocks = (messages: readonly AnthropicMessagesMessage<TextValue>[]): AnthropicMessagesImageBlock<TextValue>[] => {
  const blocks: AnthropicMessagesImageBlock<TextValue>[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image' && block.source.type === 'base64') blocks.push(block);
      else if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner.type === 'image' && inner.source.type === 'base64') blocks.push(inner);
        }
      }
    }
  }
  return blocks;
};

const rewriteImageBlock = <TBlock extends AnthropicMessagesInputContentBlock<TextValue>>(
  block: TBlock,
  compressedData: ReadonlyMap<AnthropicMessagesImageBlock<TextValue>, string>,
): TBlock => {
  if (block.type === 'image') {
    const data = compressedData.get(block);
    if (data === undefined) return block;
    return {
      ...block,
      source: { type: 'base64', media_type: 'image/webp', data },
    };
  }
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    let changed = false;
    const content = block.content.map(inner => {
      if (inner.type !== 'image') return inner;
      const data = compressedData.get(inner);
      if (data === undefined) return inner;
      changed = true;
      return {
        ...inner,
        source: { type: 'base64', media_type: 'image/webp', data },
      };
    });
    return changed ? { ...block, content } : block;
  }
  return block;
};

const rewriteMessageImages = (
  message: AnthropicMessagesMessage<TextValue>,
  compressedData: ReadonlyMap<AnthropicMessagesImageBlock<TextValue>, string>,
): AnthropicMessagesMessage<TextValue> => {
  if (!Array.isArray(message.content)) return message;
  let changed = false;
  if (message.role === 'assistant') {
    const content = message.content.map(block => {
      const next = rewriteImageBlock(block, compressedData);
      if (next !== block) changed = true;
      return next;
    });
    return changed ? { ...message, content } : message;
  }
  const content = message.content.map(block => {
    const next = rewriteImageBlock(block, compressedData);
    if (next !== block) changed = true;
    return next;
  });
  return changed ? { ...message, content } : message;
};

// Recompresses every inline base64 image across all message roles and nested
// `tool_result.content[]` to WebP copy-on-write. The request-local dedup map
// goes out of scope when this async activation returns — strictly before the
// long-lived upstream SSE stream starts — so source base64 strings are not
// retained on heap during streaming.
export const compressAnthropicInlineImages = async (
  body: AnthropicMessagesPayload<TextValue>,
  upstreamModelId: string,
  imageProcessor: ImageProcessor,
  fileStore?: LazyTextBlobStore,
): Promise<AnthropicMessagesPayload<TextValue>> => {
  const blocks = collectImageBlocks(body.messages);
  if (blocks.length === 0) return body;

  const caps = claudeImageCaps(upstreamModelId);
  const targetSize: ImageSizeCalculator = source => fitWithin(source, caps);
  const compress = memoizedBase64Compressor(targetSize, imageProcessor);
  const compressedData = new Map<AnthropicMessagesImageBlock<TextValue>, string>();
  const blobCache = new Map<string, Promise<string>>();
  await Promise.all(
    blocks.map(async block => {
      if (block.source.type !== 'base64') throw new Error('Image compressor received a non-base64 source');
      const rawData = await unspillLazyText(block.source.data, fileStore, blobCache);
      compressedData.set(block, await compress(rawData));
    }),
  );

  let changed = false;
  const messages = body.messages.map(message => {
    const next = rewriteMessageImages(message, compressedData);
    if (next !== message) changed = true;
    return next;
  });

  return changed ? { ...body, messages } : body;
};

const isAnthropicMessagesThinkingDisplay = (value: unknown): value is AnthropicMessagesThinkingDisplay =>
  value === 'omitted' || value === 'summarized' || value === 'full';

export const resolveAnthropicMessagesDownstreamThinkingDisplay = (
  body: Pick<AnthropicMessagesPayload<TextValue>, 'thinking'>,
  upstreamModelId: string,
): AnthropicMessagesThinkingDisplay | undefined => {
  const thinking = body.thinking;
  const display = thinking?.type === 'enabled' || thinking?.type === 'adaptive' ? thinking.display : undefined;
  if (display !== undefined) {
    return isAnthropicMessagesThinkingDisplay(display) ? display : undefined;
  }
  return isVersionAtLeast(parseClaudeVersion(upstreamModelId), 4, 7) ? 'omitted' : 'summarized';
};

// Promote `thinking.display` to `'summarized'` on the Copilot wire so Copilot
// emits `thinking_delta` frames during long extended thinking instead of going
// silent and hitting Copilot's ~60s HTTP idle cutoff. When downstream wanted
// `'omitted'`, `omitThinkingTextFromEvent` strips only thinking text/deltas on
// egress while keeping every `signature` byte intact.
//
// References:
// - https://github.com/ericc-ch/copilot-api/issues/223
// - https://github.com/copilot-extensions/user-feedback/issues/2
// - https://github.com/microsoft/vscode-copilot-release/issues/7640
// - https://github.com/anthropics/claude-code/issues/46987
export const promoteAnthropicThinkingDisplay = (
  body: AnthropicMessagesPayload<TextValue>,
  upstreamModelId: string,
): { readonly body: AnthropicMessagesPayload<TextValue>; readonly shouldExposeOmitted: boolean } => {
  const downstreamDisplay = resolveAnthropicMessagesDownstreamThinkingDisplay(body, upstreamModelId);
  const thinking = body.thinking;
  const hasActiveThinking = thinking?.type === 'enabled' || thinking?.type === 'adaptive';
  const shouldExposeOmitted = hasActiveThinking && downstreamDisplay === 'omitted';

  if (hasActiveThinking && downstreamDisplay !== undefined && downstreamDisplay !== 'full') {
    return {
      body: {
        ...body,
        thinking: {
          ...thinking,
          display: 'summarized',
        },
      },
      shouldExposeOmitted,
    };
  }

  return { body, shouldExposeOmitted };
};

export const omitThinkingTextFromEvent = (
  event: AnthropicMessagesStreamEventEx,
): AnthropicMessagesStreamEventEx | undefined => {
  if (event.type === 'content_block_start' && event.content_block.type === 'thinking') {
    return {
      ...event,
      content_block: {
        ...event.content_block,
        thinking: '',
      },
    };
  }

  if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') {
    return undefined;
  }

  return event;
};

// Strip `speed: 'fast' | 'standard'` (Copilot resolves Fast Mode via the `-fast`
// raw model ID and rejects `speed` on the wire). Unknown values pass through
// verbatim so Copilot rejects invalid caller input directly.
// https://docs.claude.com/en/build-with-claude/fast-mode
export const stripKnownSpeed = (
  body: AnthropicMessagesPayload<TextValue>,
): { readonly body: AnthropicMessagesPayload<TextValue>; readonly stampFast: boolean } => {
  const speed = body.speed;
  const stampFast = speed === 'fast';
  if (speed === 'fast' || speed === 'standard') {
    const { speed: _stripped, ...rest } = body;
    return { body: rest, stampFast };
  }
  return { body, stampFast };
};

type CacheableBlock = Extract<
  AnthropicMessagesUserContentBlock<TextValue> | AnthropicMessagesAssistantInputContentBlock<TextValue>,
  { cache_control?: unknown }
>;

const isCacheableBlock = (
  block: AnthropicMessagesUserContentBlock<TextValue> | AnthropicMessagesAssistantInputContentBlock<TextValue>,
): block is CacheableBlock =>
  block.type === 'text' || block.type === 'image' || block.type === 'tool_use' || block.type === 'tool_result';

// Port top-level `cache_control` onto the last cacheable content block and drop
// the top-level field (older Copilot validators reject root `cache_control`
// with `Extra inputs are not permitted`).
// https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L2909-L2913
// https://github.com/caozhiyuan/copilot-api/issues/269
export const applyTopLevelCacheControl = (body: AnthropicMessagesPayload<TextValue>): AnthropicMessagesPayload<TextValue> => {
  const { cache_control: topLevel, ...withoutTopLevel } = body as AnthropicMessagesPayload<TextValue> & {
    cache_control?: { type: 'ephemeral' };
  };
  if (topLevel === undefined) return body;

  for (let m = withoutTopLevel.messages.length - 1; m >= 0; m--) {
    const message = withoutTopLevel.messages[m]!;

    if (isTextValue(message.content)) {
      const block: AnthropicMessagesTextBlockParam<TextValue> = { type: 'text', text: message.content, cache_control: topLevel };
      const updatedMessage = {
        ...message,
        content: [block],
      } as AnthropicMessagesMessage<TextValue>;
      const messages = withoutTopLevel.messages.map((item, idx) => (idx === m ? updatedMessage : item));
      return { ...withoutTopLevel, messages };
    }

    for (let b = message.content.length - 1; b >= 0; b--) {
      const block = message.content[b]!;
      if (!isCacheableBlock(block)) continue;
      if (block.cache_control !== undefined) {
        return withoutTopLevel;
      }
      const updatedBlock = { ...block, cache_control: topLevel };
      const content = message.content.map((item, idx) => (idx === b ? updatedBlock : item));
      const updatedMessage = { ...message, content } as AnthropicMessagesMessage<TextValue>;
      const messages = withoutTopLevel.messages.map((item, idx) => (idx === m ? updatedMessage : item));
      return { ...withoutTopLevel, messages };
    }
  }

  return withoutTopLevel;
};

const stripExtensionsFromBlock = <T>(block: T): T => {
  if (typeof block !== 'object' || block === null) return block;
  const record = block as Record<string, unknown>;
  const cacheControl = record.cache_control;
  if (!cacheControl || typeof cacheControl !== 'object') return block;

  const ccRecord = cacheControl as Record<string, unknown>;
  if (!Object.hasOwn(ccRecord, 'scope') && !Object.hasOwn(ccRecord, 'ttl')) return block;

  const { scope: _scope, ttl: _ttl, ...rest } = ccRecord;
  if (Object.keys(rest).length > 0) {
    return { ...record, cache_control: rest } as T;
  }
  const { cache_control: _cc, ...withoutCacheControl } = record;
  return withoutCacheControl as T;
};

const mapIfChanged = <T>(items: T[], transform: (item: T) => T): T[] => {
  let changed = false;
  const next = items.map(item => {
    const updated = transform(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : items;
};

const stripExtensionsFromContentBlock = <T>(block: T): T => {
  const stripped = stripExtensionsFromBlock(block);
  if (typeof stripped !== 'object' || stripped === null) return stripped;
  const record = stripped as Record<string, unknown>;
  if (record.type === 'tool_result' && Array.isArray(record.content)) {
    const inner = mapIfChanged(record.content, stripExtensionsFromBlock);
    if (inner !== record.content) {
      return { ...record, content: inner } as T;
    }
  }
  return stripped;
};

// Strip `scope` and `ttl` from every `cache_control` across `system[]`,
// `tools[]`, `messages[].content[]`, and nested `tool_result.content[]`.
// Must run after `applyTopLevelCacheControl` so ported markers are cleaned too.
// https://github.com/caozhiyuan/copilot-api/issues/143
// https://github.com/caozhiyuan/copilot-api/issues/144
// https://github.com/caozhiyuan/copilot-api/issues/269
export const stripCacheControlExtensions = (body: AnthropicMessagesPayload<TextValue>): AnthropicMessagesPayload<TextValue> => {
  const system = Array.isArray(body.system)
    ? mapIfChanged(body.system, stripExtensionsFromBlock)
    : body.system;
  const tools = body.tools !== undefined
    ? mapIfChanged(body.tools, stripExtensionsFromBlock)
    : body.tools;
  const messages = mapIfChanged(body.messages, message => {
    if (!Array.isArray(message.content)) return message;
    const content = mapIfChanged(message.content as unknown[], stripExtensionsFromContentBlock);
    return content === (message.content as unknown[])
      ? message
      : ({ ...message, content } as typeof message);
  });

  if (system === body.system && tools === body.tools && messages === body.messages) {
    return body;
  }
  return {
    ...body,
    ...(system !== undefined ? { system } : {}),
    ...(tools !== undefined ? { tools } : {}),
    messages,
  };
};

// Copilot rejects `tools[N].eager_input_streaming` with `Extra inputs are not permitted`.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L1761
export const stripEagerInputStreaming = (body: AnthropicMessagesPayload<TextValue>): AnthropicMessagesPayload<TextValue> => {
  const tools = body.tools;
  if (!tools?.some(tool => 'eager_input_streaming' in tool)) return body;

  const strippedTools = tools.map(tool => {
    if (!('eager_input_streaming' in tool)) return tool;
    const { eager_input_streaming: _, ...rest } = tool as typeof tool & {
      eager_input_streaming?: unknown;
    };
    return rest;
  });

  return { ...body, tools: strippedTools };
};

// Live reports against GitHub Copilot's `/v1/messages` show its validator
// rejects `safeguards` with `400 Extra inputs are not permitted`, matching
// `normalizeCopilotAnthropicBeta` which drops the paired `dangerous-tool-use-*`
// beta header.
// https://github.com/BerriAI/litellm/issues/57184#issuecomment-7591610768
// https://github.com/BerriAI/litellm/pull/56873
// https://github.com/BerriAI/litellm/pull/57243
export const stripSafeguards = (body: AnthropicMessagesPayload<TextValue>): AnthropicMessagesPayload<TextValue> => {
  if (!Object.hasOwn(body, 'safeguards')) return body;
  const { safeguards: _, ...rest } = body as AnthropicMessagesPayload<TextValue> & { safeguards?: unknown };
  return rest;
};

const isContextWindowErrorText = (text: string): boolean =>
  text.includes('Request body is too large for model context window') || text.includes('context_length_exceeded');

const isAnthropicContextWindowError = (
  error: ProtocolOperationError<'anthropicMessages'>,
): boolean => {
  if (error.kind === 'protocol') {
    return isContextWindowErrorText(error.error.error.message)
      || isContextWindowErrorText(error.error.error.type);
  }
  if (error.kind === 'raw') {
    return isContextWindowErrorText(formatBufferedBodySnippet(error.body));
  }
  return false;
};

// Rewrite Copilot's context-window error bodies to Anthropic's canonical 400
// `prompt is too long` envelope so Claude Code triggers auto-compaction, while
// preserving upstream response headers verbatim (`encode-protocol-response` owns response framing headers).
export const rewriteAnthropicContextWindowError = (
  error: ProtocolOperationError<'anthropicMessages'>,
): ProtocolOperationError<'anthropicMessages'> | null => {
  if ((error.kind !== 'protocol' && error.kind !== 'raw') || !isAnthropicContextWindowError(error)) {
    return null;
  }

  return {
    kind: 'protocol',
    head: { status: 400, headers: error.head.headers },
    error: {
      type: 'error',
      error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE },
    },
  };
};
