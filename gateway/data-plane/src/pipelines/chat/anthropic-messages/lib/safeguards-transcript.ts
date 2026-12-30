import {
  isJsonObject,
  isLazyText,
  isTextValue,
  readLazyTextPrefix,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';

export const DANGEROUS_TOOL_USE_SAFEGUARD_TYPE = 'dangerous_tool_use';
// Claude Code pairs `safeguards` with dated `dangerous-tool-use-*` beta values.
// https://code.claude.com/docs/en/llm-gateway-protocol#feature-pass-through
// https://github.com/BerriAI/litellm/pull/60267
const DANGEROUS_TOOL_USE_BETA_PREFIX = 'dangerous-tool-use-';

// Transcript limits (24k / 2k chars) match LiteLLM's safeguards defaults; the
// 16k classifier_context cap is a Floway-local bound.
// https://github.com/BerriAI/litellm/blob/4524e64c559ab472402e092f8ad182f6c3e838d2/litellm/llms/anthropic/messages/safeguards.py#L60-L61
const DEFAULT_TRANSCRIPT_CHAR_BUDGET = 24_000;
const DEFAULT_TRANSCRIPT_LINE_CHAR_LIMIT = 2_000;
const CLASSIFIER_CONTEXT_CHAR_LIMIT = 16_000;

const TRUNCATION_MARKER = ' [truncated]';
const USER_MIDDLE_TRUNCATION_MARKER = ' [middle truncated] ';
const CLAUDE_CODE_REMINDER_PREFIX = '<system-reminder>';
const TRANSCRIPT_OMISSION_MARKER = JSON.stringify({ meta: 'earlier turns omitted' });
const GIT_STATE_KEYS = ['cwd', 'root', 'branch', 'default_branch', 'visibility'] as const;

type AnthropicMessagesPayloadWithSafeguards = AnthropicMessagesPayload<TextValue> & {
  readonly safeguards?: unknown;
};

interface TranscriptLimits {
  readonly charBudget: number;
  readonly lineCharLimit: number;
}

const DEFAULT_TRANSCRIPT_LIMITS: TranscriptLimits = {
  charBudget: DEFAULT_TRANSCRIPT_CHAR_BUDGET,
  lineCharLimit: DEFAULT_TRANSCRIPT_LINE_CHAR_LIMIT,
};

export const findDangerousToolUseSafeguard = (
  payload: AnthropicMessagesPayload<TextValue>,
): Record<string, unknown> | null => {
  const rawSafeguards = (payload as AnthropicMessagesPayloadWithSafeguards).safeguards;
  if (!Array.isArray(rawSafeguards)) return null;
  for (const entry of rawSafeguards) {
    if (isJsonObject(entry) && entry.type === DANGEROUS_TOOL_USE_SAFEGUARD_TYPE) {
      return entry;
    }
  }
  return null;
};

const isDangerousToolUseBeta = (token: string): boolean =>
  token.toLowerCase().startsWith(DANGEROUS_TOOL_USE_BETA_PREFIX);

export const stripDangerousToolUseFromRequest = (
  payload: AnthropicMessagesPayload<TextValue>,
  anthropicBeta: readonly string[],
): {
  readonly payload: AnthropicMessagesPayload<TextValue>;
  readonly anthropicBeta: readonly string[];
} => {
  const withSafeguards = payload as AnthropicMessagesPayloadWithSafeguards;
  let nextPayload: AnthropicMessagesPayload<TextValue> = payload;
  if (Array.isArray(withSafeguards.safeguards)) {
    const remaining = withSafeguards.safeguards.filter(
      entry => !(isJsonObject(entry) && entry.type === DANGEROUS_TOOL_USE_SAFEGUARD_TYPE),
    );
    if (remaining.length !== withSafeguards.safeguards.length) {
      const { safeguards: _dropped, ...rest } = withSafeguards;
      nextPayload = remaining.length > 0
        ? { ...rest, safeguards: remaining } as AnthropicMessagesPayload<TextValue>
        : rest;
    }
  }

  const nextBeta = anthropicBeta.some(isDangerousToolUseBeta)
    ? anthropicBeta.filter(token => !isDangerousToolUseBeta(token))
    : anthropicBeta;

  return { payload: nextPayload, anthropicBeta: nextBeta };
};

export const renderClassifierContext = (classifierContext: unknown): string => {
  if (!isJsonObject(classifierContext)) return '{}';
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(classifierContext)) {
    if (key === 'git_state' && isJsonObject(value)) {
      const reducedGitState: Record<string, unknown> = {};
      for (const gitKey of GIT_STATE_KEYS) {
        if (gitKey in value) reducedGitState[gitKey] = value[gitKey];
      }
      normalized.git_state = reducedGitState;
    } else {
      normalized[key] = value;
    }
  }
  const serialized = JSON.stringify(normalized);
  if (serialized.length <= CLASSIFIER_CONTEXT_CHAR_LIMIT) return serialized;
  return `${serialized.slice(0, CLASSIFIER_CONTEXT_CHAR_LIMIT - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`;
};

interface TranscriptLine {
  readonly text: string;
  readonly fromUser: boolean;
}

const clipEnd = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}${TRUNCATION_MARKER}`;

const clipUserMiddle = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const headLen = Math.floor(limit / 2);
  const tailLen = limit - headLen;
  return `${text.slice(0, headLen)}${USER_MIDDLE_TRUNCATION_MARKER}${text.slice(text.length - tailLen)}`;
};

const readBoundedTextValue = async (
  value: TextValue,
  limit: number,
  mode: 'end' | 'middle',
  fileStore: LazyTextBlobStore | undefined,
): Promise<string> => {
  if (!isLazyText(value)) {
    return mode === 'middle' ? clipUserMiddle(value, limit) : clipEnd(value, limit);
  }
  const prefix = await readLazyTextPrefix(value, limit + 1, fileStore);
  if (prefix.length <= limit) return prefix;
  return `${prefix.slice(0, limit)}${TRUNCATION_MARKER}`;
};

// Reasoning-blind transcript (Anthropic auto-mode design): retain only user
// text, compaction summaries, and prior assistant tool_use inputs so tool
// outputs cannot inject instructions and assistant prose or thinking cannot
// rationalize calls.
// https://www.anthropic.com/research/claude-code-auto-mode
const extractMessageLines = async (
  message: AnthropicMessagesMessage<TextValue>,
  lineCharLimit: number,
  fileStore: LazyTextBlobStore | undefined,
): Promise<TranscriptLine[]> => {
  const lines: TranscriptLine[] = [];

  if (message.role === 'user') {
    if (isTextValue(message.content)) {
      const text = await readBoundedTextValue(message.content, lineCharLimit, 'middle', fileStore);
      if (text.trim().length > 0) {
        const fromUser = !text.trimStart().startsWith(CLAUDE_CODE_REMINDER_PREFIX);
        lines.push({ text: JSON.stringify({ user: text }), fromUser });
      }
      return lines;
    }
    if (!Array.isArray(message.content)) return lines;
    for (const block of message.content) {
      if (!isJsonObject(block) || block.type !== 'text' || !isTextValue(block.text)) continue;
      const text = await readBoundedTextValue(block.text, lineCharLimit, 'middle', fileStore);
      if (text.trim().length === 0) continue;
      const fromUser = !text.trimStart().startsWith(CLAUDE_CODE_REMINDER_PREFIX);
      lines.push({ text: JSON.stringify({ user: text }), fromUser });
    }
    return lines;
  }

  if (message.role === 'assistant' && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isJsonObject(block)) continue;
      if (block.type === 'tool_use') {
        const renderedInput = JSON.stringify(block.input ?? null);
        const input = renderedInput.length <= lineCharLimit
          ? block.input ?? null
          : clipEnd(renderedInput, lineCharLimit);
        lines.push({
          text: JSON.stringify({ assistant_tool_call: { name: block.name, input } }),
          fromUser: false,
        });
      } else if (block.type === 'compaction' && isTextValue(block.content)) {
        const summary = await readBoundedTextValue(block.content, lineCharLimit, 'end', fileStore);
        if (summary.trim().length > 0) {
          lines.push({
            text: JSON.stringify({ conversation_summary: summary }),
            fromUser: false,
          });
        }
      }
    }
  }

  return lines;
};

const renderedSize = (lines: readonly TranscriptLine[]): number =>
  lines.reduce((total, line) => total + line.text.length + 1, 0);

const newestLinesWithin = (lines: readonly TranscriptLine[], budget: number): TranscriptLine[] => {
  const kept: TranscriptLine[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const cost = line.text.length + 1;
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return kept.reverse();
};

export const renderSafeguardsTranscript = async (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
  fileStore: LazyTextBlobStore | undefined,
  limits: TranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
): Promise<string> => {
  const entryCap = Math.max(Math.floor(limits.charBudget / 4), 1);
  const effectiveLineLimit = Math.min(limits.lineCharLimit, entryCap);

  const perMessage: TranscriptLine[][] = [];
  for (const message of messages) {
    perMessage.push(await extractMessageLines(message, effectiveLineLimit, fileStore));
  }

  const allLines = perMessage.flat();
  if (renderedSize(allLines) <= limits.charBudget) {
    return allLines.map(line => line.text).join('\n');
  }

  const opening = perMessage[0]!;
  const later = perMessage.slice(1).flat();
  const keptOpening = newestLinesWithin(opening, Math.floor(limits.charBudget / 2));
  const openingCut = keptOpening.length < opening.length;
  const markerCost = TRANSCRIPT_OMISSION_MARKER.length + 1;
  const laterBudget = Math.max(limits.charBudget - renderedSize(keptOpening) - markerCost, 0);

  // Reserve budget for later real user messages first so explicit approvals
  // and restrictions outlive older tool calls.
  const keptLaterIndexes = new Set<number>();
  let usedLater = 0;
  const userBudget = Math.floor(laterBudget / 2);
  for (let i = later.length - 1; i >= 0; i--) {
    const line = later[i]!;
    if (!line.fromUser) continue;
    const cost = line.text.length + 1;
    if (usedLater + cost > userBudget) continue;
    keptLaterIndexes.add(i);
    usedLater += cost;
  }

  for (let i = later.length - 1; i >= 0; i--) {
    if (keptLaterIndexes.has(i)) continue;
    const line = later[i]!;
    const cost = line.text.length + 1;
    if (usedLater + cost > laterBudget) break;
    keptLaterIndexes.add(i);
    usedLater += cost;
  }

  const sortedIndexes = [...keptLaterIndexes].sort((a, b) => a - b);
  const output: string[] = keptOpening.map(line => line.text);
  if (openingCut || (later.length > 0 && sortedIndexes[0] !== 0)) {
    output.push(TRANSCRIPT_OMISSION_MARKER);
  }
  for (let i = 0; i < sortedIndexes.length; i++) {
    const idx = sortedIndexes[i]!;
    if (i > 0 && idx > sortedIndexes[i - 1]! + 1) {
      output.push(TRANSCRIPT_OMISSION_MARKER);
    }
    output.push(later[idx]!.text);
  }
  return output.join('\n');
};
