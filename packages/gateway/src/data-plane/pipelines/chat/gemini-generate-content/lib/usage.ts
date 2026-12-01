import {
  billableServiceTier,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';

const nonNegativeSafeInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export const billableUsageFromGeminiEventSafe = (
  event: GeminiGenerateContentStreamEvent,
  warn: (message: string) => void,
): BillableUsage | null => {
  if ('error' in event || event.usageMetadata === undefined) return null;
  const usage = event.usageMetadata;
  if (usage.promptTokenCount === undefined && usage.candidatesTokenCount === undefined) return null;

  const prompt = usage.promptTokenCount === undefined ? 0 : nonNegativeSafeInt(usage.promptTokenCount);
  const candidates = usage.candidatesTokenCount === undefined ? 0 : nonNegativeSafeInt(usage.candidatesTokenCount);
  const toolUsePrompt = usage.toolUsePromptTokenCount === undefined ? 0 : nonNegativeSafeInt(usage.toolUsePromptTokenCount);
  const thoughts = usage.thoughtsTokenCount === undefined ? 0 : nonNegativeSafeInt(usage.thoughtsTokenCount);
  if (prompt === null || candidates === null || toolUsePrompt === null || thoughts === null) {
    warn(`Ignoring malformed Gemini usageMetadata counts: prompt=${String(usage.promptTokenCount)} candidates=${String(usage.candidatesTokenCount)}`);
    return null;
  }

  const totalInput = prompt + toolUsePrompt;
  const rawCached = usage.cachedContentTokenCount;
  const cacheRead = rawCached === undefined ? 0 : nonNegativeSafeInt(rawCached);
  let input: number;
  let effectiveCacheRead: number;
  if (cacheRead === null) {
    warn(`Ignoring malformed Gemini cachedContentTokenCount=${String(rawCached)}`);
    input = totalInput;
    effectiveCacheRead = 0;
  } else if (cacheRead > totalInput) {
    // Degrade safely without throwing RangeError on third-party usage anomalies.
    warn(`Gemini cachedContentTokenCount (${cacheRead}) exceeds total input tokens (${totalInput}); clamping non-cached input to 0`);
    input = 0;
    effectiveCacheRead = cacheRead;
  } else {
    const split = splitInclusiveInputTokens(totalInput, cacheRead, undefined);
    input = split.input;
    effectiveCacheRead = split.cacheRead;
  }

  const tier = billableServiceTier(usage.serviceTier);
  return {
    input,
    cacheRead: effectiveCacheRead,
    cacheWrite: 0,
    cacheWrite1h: 0,
    output: candidates + thoughts,
    ...(tier !== null ? { tier } : {}),
  };
};

// --- First-output-token detection ---

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

// Gemini streams content as Parts. Answer text, thought summaries, function
// calls, inline data, and generated code follow decoding; signature-only
// trailers carry no output of their own.
// https://ai.google.dev/api/generate-content#Part
const hasGeminiGenerateContentPartOutput = (part: GeminiGenerateContentPart): boolean =>
  nonEmptyString(part.text)
  || (part.functionCall !== undefined && nonEmptyString(part.functionCall.name))
  || part.inlineData !== undefined
  || part.executableCode !== undefined;

export const isGeminiGenerateContentOutputEvent = (
  event: GeminiGenerateContentStreamEvent,
): boolean => {
  if ('error' in event) return false;
  return (event.candidates ?? []).some(candidate =>
    (candidate.content?.parts ?? []).some(hasGeminiGenerateContentPartOutput));
};
