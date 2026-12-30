import {
  encodeBase64,
  isJsonObject,
  isLazyText,
  isTextValue,
  lazy,
  parseJSONWithRawNumbers,
  parseJsonNumber,
  readFiniteJsonNumber,
  readLazyBase64Bytes,
  readLazyBase64PrefixBytes,
  type LazyTextBlobStore,
  type MaybeRaw,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  isJsonMediaType,
  isLazyUploadedFile,
  mediaTypeEssence,
  type HttpMultipartPart,
  type LazyUploadedFile,
} from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';

// A decision request carries evidence and typed questions. OpenAI Decisions
// and System One hold text, JSON, and images, and Gemini Decisions holds text
// and images with structured JSON sent as text; the canonical form keeps text,
// JSON, and images, and Gemini alone also reads audio, video, and documents. A
// System One target additionally gates images behind a vendor header this
// gateway sends only through a custom upstream's ingress rules.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://docs.typesafe.ai/images
// https://aistudio.google.com/docs/decisions-api#input
interface DecisionTextPart {
  type: 'text';
  text: string;
}

interface DecisionJsonPart {
  type: 'json';
  data: Record<string, unknown> | readonly unknown[];
}

// Inline bytes name their media type, which a data URL and a System One asset
// both need. Each dialect's own hint for how much detail to spend on a medium
// stays in `raw`, since no two dialects define the same one.
type DecisionMediaSource = { data: TextValue; mimeType: string } | { uri: string };

interface DecisionMediaPart {
  type: 'image' | 'audio' | 'video' | 'document';
  source: DecisionMediaSource;
}

type DecisionContentPart = DecisionTextPart | DecisionJsonPart | DecisionMediaPart;

// The evidence the questions are asked about. `text` and `json` are the two
// single-value forms System One accepts directly; `parts` keeps an ordered mix
// including images.
type DecisionState =
  | { kind: 'text'; value: string }
  | { kind: 'json'; value: Record<string, unknown> | readonly unknown[]; images?: readonly DecisionMediaPart[] }
  | { kind: 'parts'; parts: readonly DecisionContentPart[] };

// Anywhere a description goes — a question's instructions, a Choice option's
// description, a Score level, or a Noul's criteria — System One accepts text,
// a JSON object, a JSON array, or null, and reads structure as given. Both
// official SDKs type it identically:
// https://github.com/typesafe-ai/typesafe-typescript/blob/main/src/types.ts
// `type EntryType = string | Asset | TextWithAssets | { [key: string]:
//  ContentValue } | ContentValue[] | null`
type DecisionEntry = string | Record<string, unknown> | readonly unknown[] | null;

// A parsed question never carries null: each dialect's reader either rejects
// a null description or drops it.
type DecisionDescription = Exclude<DecisionEntry, null>;

// Instructions are text, an ordered content mix, or a structured value. The
// shape states which one, since a System One asset reference is a content mix
// and a plain System One array is data.
// https://docs.typesafe.ai/primitives#advanced-structure
type DecisionInstructions =
  | { kind: 'text'; value: string }
  | { kind: 'json'; value: Record<string, unknown> | readonly unknown[] }
  | { kind: 'parts'; parts: readonly DecisionContentPart[] };

// Choice values are typed: the OpenAI contract defines value as string or
// boolean and treats `true` and `"true"` as distinct options. System One keys
// options by string, so a target on that dialect cannot represent a collision
// between the two.
interface DecisionChoiceOption {
  value: string | boolean;
  description?: DecisionDescription;
}

interface DecisionScoreLevel {
  // A level is the whole description System One scores against, so it carries
  // the same string-or-structure shape as any other description.
  label: DecisionDescription;
  description?: DecisionDescription;
}

interface DecisionNoulQuestion {
  type: 'noul';
  name: string;
  // Omitted or null is legal: a question may carry its whole meaning in
  // `criteria`.
  instructions?: DecisionInstructions;
  criteria?: { true?: DecisionDescription; false?: DecisionDescription };
}

interface DecisionChoiceQuestion {
  type: 'choice';
  name: string;
  // Omitted or null is legal: a question may carry its whole meaning in
  // `criteria`.
  instructions?: DecisionInstructions;
  options: readonly DecisionChoiceOption[];
}

interface DecisionScoreQuestion {
  type: 'score';
  name: string;
  // Omitted or null is legal: a question may carry its whole meaning in
  // `criteria`.
  instructions?: DecisionInstructions;
  // Ordered from lowest to highest; the index is the level number. The model
  // returns a probability-weighted average, so the score can fall between two
  // levels.
  levels: readonly DecisionScoreLevel[];
}

type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export interface CanonicalDecisionRequest {
  // The ingress dialect the client spoke. Present for HTTP requests so a
  // same-dialect forward preserves vendor extensions verbatim; omitted for
  // internal sub-requests, which serialize from the canonical fields below.
  sourceProtocol?: DecisionProtocol;
  raw?: Record<string, unknown>;
  state: DecisionState;
  questions: readonly DecisionQuestion[];
  // System One lets an image be referenced from anywhere text can go, and only
  // its `state` and string `instructions` references can be lifted into the
  // canonical form. A reference inside a question's criteria or structured
  // instructions stays here, where no other dialect can receive it.
  // https://docs.typesafe.ai/images
  uncarriedAssetReferences?: readonly { question: string; reference: string }[];
}

// Probabilities keep the upstream's own number token: a parsed JavaScript
// number would re-serialize `1.0` as `1` and a value beyond the double range as
// `null`, and a decision answer is exactly the place those digits matter.
interface DecisionNoulAnswer {
  type: 'noul';
  name: string;
  // Probability that the answer is yes. Noul has no separate confidence.
  noul: MaybeRaw<number>;
}

interface DecisionChoiceAnswer {
  type: 'choice';
  name: string;
  choice: string | boolean;
  // Every dialect marks these required on a Choice answer.
  confidence: MaybeRaw<number>;
  // One entry per supplied option, summing to 1.
  probabilities: readonly { value: string | boolean; probability: MaybeRaw<number> }[];
}

interface DecisionScoreAnswer {
  type: 'score';
  name: string;
  score: MaybeRaw<number>;
  // Every dialect marks these required on a Score answer.
  confidence: MaybeRaw<number>;
  // Level label keyed by level number. Every System One and Gemini answer
  // carries it; the OpenAI shape inlines each label instead.
  // System One echoes each level's criteria value verbatim, so a structured
  // criteria comes back structured.
  legend?: Record<string, DecisionEntry>;
  probabilities: readonly { value: number; label?: string; probability: MaybeRaw<number> }[];
}

// The model declined one question. The OpenAI dialect defines this answer; the
// System One dialect has no refusal case at all. It carries no probability; the
// standard defines no reason string.
interface DecisionRefusalAnswer {
  type: 'refusal';
  name: string;
}

type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer | DecisionRefusalAnswer;

export interface CanonicalDecisionResponse {
  raw: Record<string, unknown>;
  // The model id the upstream reports answering with, rendered back to the
  // client. It can differ from the Floway model id, since a provider may update
  // weights behind a stable alias.
  model?: string;
  answers: readonly DecisionAnswer[];
  // The upstream's input policy rejected the prompt, so it evaluated no
  // question. Only Gemini Decisions reports this in the body, as
  // `prompt_feedback.block_reason`.
  // https://aistudio.google.com/api-reference/decisions#Resource:PromptFeedback
  // https://aistudio.google.com/docs/decisions-api#request
  blocked?: { reason: string; message?: string };
  readonly usage: DecisionUsage;
}

// On OpenAI Decisions, `cachedTokens` and `cacheWriteTokens` are subsets of
// `inputTokens`.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
export interface DecisionUsage {
  inputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
}

export interface ParsedDecisionRequest {
  model: string;
  request: CanonicalDecisionRequest;
}

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} must be a non-empty string`);
  return value;
};

// Answer numbers keep their source token when the upstream body was parsed with
// `parseJSONWithRawNumbers`, so a probability re-serializes byte for byte.
const finiteNumber = (value: unknown, field: string): MaybeRaw<number> => parseJsonNumber(value, field);

// OpenAI requires 2–255 choices and 2–10 levels; System One's schema permits a
// single option or level, and these stricter bounds are applied to both.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://docs.typesafe.ai/primitives/score
const CHOICE_OPTION_MIN = 2;
const CHOICE_OPTION_MAX = 255;
const SCORE_LEVEL_MIN = 2;
const SCORE_LEVEL_MAX = 10;

// Gemini Decisions allows 2–255 of each and up to 1,000 questions.
// https://aistudio.google.com/docs/decisions-api#limits
const GEMINI_LEVEL_MAX = 255;
const GEMINI_QUESTION_MAX = 1000;

// --- System One assets ----------------------------------------------------

const systemOneTextEncoder = new TextEncoder();
const systemOneFatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

// Permitted explicit part Content-Type values on a System One multipart upload;
// an omitted part Content-Type header is also allowed.
// https://docs.typesafe.ai/images#over-http
const SYSTEMONE_MULTIPART_IMAGE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'application/octet-stream',
]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const;

// TypeSafe detects image formats from the uploaded bytes rather than trusting
// headers or filenames.
// https://api.typesafe.ai/openapi.json
const detectSystemOneImageFormat = (bytes: Uint8Array): 'png' | 'jpeg' | undefined => {
  if (bytes.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return 'png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    return 'jpeg';
  }
  return undefined;
};

// A System One image is an entry in a top-level `assets` map, referenced by a
// string written anywhere text can go (as a whole string value or embedded in
// a longer string).
// https://docs.typesafe.ai/images
interface SystemOneAssetIndex {
  readonly byRef: ReadonlyMap<string, DecisionMediaPart>;
  readonly keysLongestFirst: readonly string[];
}

const buildSystemOneAssetIndex = (assets: unknown): SystemOneAssetIndex => {
  const byRef = new Map<string, DecisionMediaPart>();
  if (isJsonObject(assets)) {
    for (const [reference, asset] of Object.entries(assets)) {
      if (reference.length === 0 || !isJsonObject(asset) || (asset.type !== undefined && asset.type !== 'image')) continue;
      const format = typeof asset.format === 'string' ? asset.format : 'png';
      const data = isTextValue(asset.data_base64) ? asset.data_base64 : '';
      byRef.set(reference, { type: 'image', source: { data, mimeType: `image/${format === 'jpg' ? 'jpeg' : format}` } });
    }
  }
  return {
    byRef,
    keysLongestFirst: [...byRef.keys()].sort((a, b) => b.length - a.length),
  };
};

// Whole values match first; in longer strings, references are replaced left to
// right without overlap (longest key wins ties at the same position).
// https://docs.typesafe.ai/images#references
const scanSystemOneString = (
  text: string,
  index: SystemOneAssetIndex,
  onRef: (reference: string, image: DecisionMediaPart) => void,
  onText?: (segment: string) => void,
): boolean => {
  if (index.byRef.size === 0) return false;
  const whole = index.byRef.get(text);
  if (whole !== undefined) {
    onRef(text, whole);
    return true;
  }
  let matched = false;
  let cursor = 0;
  while (cursor < text.length) {
    let bestIndex = -1;
    let bestKey: string | undefined;
    for (const key of index.keysLongestFirst) {
      const hit = text.indexOf(key, cursor);
      if (hit === -1) continue;
      if (bestIndex === -1 || hit < bestIndex || (hit === bestIndex && key.length > bestKey!.length)) {
        bestIndex = hit;
        bestKey = key;
      }
    }
    if (bestIndex === -1 || bestKey === undefined) break;
    if (bestIndex > cursor) onText?.(text.slice(cursor, bestIndex));
    onRef(bestKey, index.byRef.get(bestKey)!);
    matched = true;
    cursor = bestIndex + bestKey.length;
  }
  if (matched && cursor < text.length) onText?.(text.slice(cursor));
  return matched;
};

const splitSystemOneTextWithAssets = (text: string, index: SystemOneAssetIndex): readonly DecisionContentPart[] | null => {
  const parts: DecisionContentPart[] = [];
  const matched = scanSystemOneString(
    text,
    index,
    (_reference, image) => { parts.push(image); },
    segment => { parts.push({ type: 'text', text: segment }); },
  );
  return matched ? parts : null;
};

const walkAssetImages = (
  value: unknown,
  index: SystemOneAssetIndex,
  visit: (reference: string, image: DecisionMediaPart) => void,
): void => {
  if (index.byRef.size === 0) return;
  if (typeof value === 'string') {
    scanSystemOneString(value, index, visit);
    return;
  }
  if (Array.isArray(value)) { for (const item of value) walkAssetImages(item, index, visit); return; }
  if (isJsonObject(value)) { for (const item of Object.values(value)) walkAssetImages(item, index, visit); }
};

// One image per distinct reference.
const collectAssetImages = (value: unknown, index: SystemOneAssetIndex): DecisionMediaPart[] => {
  const found: DecisionMediaPart[] = [];
  const seen = new Set<string>();
  walkAssetImages(value, index, (reference, image) => {
    if (seen.has(reference)) return;
    seen.add(reference);
    found.push(image);
  });
  return found;
};

type SystemOneImageAssetResult =
  | { readonly ok: true; readonly format: 'png' | 'jpeg'; readonly dataBase64: TextValue }
  | { readonly ok: false; readonly reason: string };

// System One accepts `png`, `jpg`, and `jpeg`; emit `jpeg` so both TypeSafe
// and Microsoft Foundry (`Microsoft-Decision-1.1`) accept JPEG assets.
// https://api.typesafe.ai/openapi.json
// https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/introducing-microsoft-decision-1-1-build-faster-more-efficient-ai-applications-w/4573877
const systemOneImageFormat = (mimeType: string): 'png' | 'jpeg' | undefined => {
  if (!/^image\//i.test(mimeType)) return undefined;
  const subtype = mimeType.slice('image/'.length).toLowerCase();
  return subtype === 'png' ? 'png' : subtype === 'jpeg' || subtype === 'jpg' ? 'jpeg' : undefined;
};

// System One holds images by value only: inline PNG or JPEG bytes become an
// asset, and a URI has no asset form.
const systemOneAsset = (part: DecisionMediaPart, index: number): SystemOneImageAssetResult => {
  if (part.type !== 'image') return { ok: false, reason: `${part.type} evidence cannot reach a System One target` };
  if (!('data' in part.source)) {
    return { ok: false, reason: `image ${index} must be a base64 data URL to reach a System One target` };
  }
  const format = systemOneImageFormat(part.source.mimeType);
  if (format === undefined) {
    return { ok: false, reason: `image ${index} must be png or jpg to reach a System One target` };
  }
  return {
    ok: true,
    format,
    dataBase64: isLazyText(part.source.data)
      ? part.source.data
      : part.source.data.replace(/\s+/g, ''),
  };
};

// --- OpenAI content parts -> canonical parts ------------------------------

const isImageDetail = (value: unknown): value is 'low' | 'high' | 'auto' | 'original' =>
  value === 'low' || value === 'high' || value === 'auto' || value === 'original';

// OpenAI's image contract allows a base64 data URL or a publicly accessible
// HTTP(S) URL; cross-dialect serialization enforces that subset, and file IDs
// and other URI schemes are not supported.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
const openAIImageSource = (imageUrl: string, field: string): DecisionMediaSource => {
  if (!imageUrl.startsWith('data:')) return { uri: imageUrl };
  // RFC 2397 allows media-type parameters between the type and `;base64`.
  // https://www.rfc-editor.org/rfc/rfc2397
  const match = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is.exec(imageUrl);
  if (match === null) throw new Error(`${field} must be a base64 data URL`);
  return { data: match[2]!, mimeType: match[1]! };
};

const openAIContentPart = (part: unknown, field: string): DecisionContentPart => {
  if (!isJsonObject(part)) throw new Error(`${field} must be an object`);
  if (part.type === 'input_text') return { type: 'text', text: requiredString(part.text, `${field}.text`) };
  if (part.type === 'input_image') {
    const detail = part.detail ?? undefined;
    if (detail !== undefined && !isImageDetail(detail)) throw new Error(`${field}.detail must be one of low, high, auto, original`);
    return { type: 'image', source: openAIImageSource(requiredString(part.image_url, `${field}.image_url`), `${field}.image_url`) };
  }
  if (part.type === 'input_json') {
    if (!isJsonObject(part.data) && !Array.isArray(part.data)) throw new Error(`${field}.data must be an object or an array`);
    return { type: 'json', data: part.data as Record<string, unknown> | readonly unknown[] };
  }
  throw new Error(`${field}.type ${JSON.stringify(part.type)} is not supported`);
};

const openAIContent = (content: unknown, field: string): readonly DecisionContentPart[] | string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) throw new Error(`${field} must be a string or a non-empty array of parts`);
  return content.map((part, index) => openAIContentPart(part, `${field}[${index}]`));
};

const OPENAI_MESSAGE_ROLES = new Set(['user', 'developer', 'system', 'assistant']);

// OpenAI `input` may be a string or an ordered list of role-bearing messages.
// System One has no notion of turns, so the canonical form flattens text, JSON,
// and images into one ordered evidence list; a non-message item is rejected.
const openAIInputState = (input: unknown): DecisionState => {
  if (typeof input === 'string') return { kind: 'text', value: input };
  if (!Array.isArray(input) || input.length === 0) throw new Error('input must be a string or a non-empty array');
  const parts: DecisionContentPart[] = [];
  for (const [index, item] of input.entries()) {
    if (!isJsonObject(item)) throw new Error(`input[${index}] must be an object`);
    if (!OPENAI_MESSAGE_ROLES.has(String(item.role))) throw new Error(`input[${index}].role is not supported`);
    const content = openAIContent(item.content, `input[${index}].content`);
    if (typeof content === 'string') parts.push({ type: 'text', text: content });
    else parts.push(...content);
  }
  // A sole JSON part keeps its structure; every other mix becomes ordered parts.
  const only = parts.length === 1 ? parts[0] : undefined;
  if (only?.type === 'json') return { kind: 'json', value: only.data };
  return { kind: 'parts', parts };
};

// --- System One request -> canonical --------------------------------------

// Unknown top-level fields are rejected rather than silently dropped, so a
// caller's mistake reaches them instead of being hidden from the model.
const SYSTEMONE_TOP_LEVEL_FIELDS = new Set(['model', 'state', 'questions', 'assets']);

// System One reads a structured instruction as given, so the structure is kept
// rather than stringified into text the model would parse. Asset references in
// a string instruction (whole-value or embedded) become ordered content parts.
// Omitted and null both mean "no instructions": both SDKs type it as optional
// and nullable, so a question may carry its whole meaning in `criteria`.
const typesafeSystemOneInstructions = (value: unknown, field: string, assetIndex: SystemOneAssetIndex): { instructions?: DecisionInstructions } => {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    const parts = splitSystemOneTextWithAssets(value, assetIndex);
    return { instructions: parts === null ? { kind: 'text', value } : { kind: 'parts', parts } };
  }
  if (isJsonObject(value) || Array.isArray(value)) return { instructions: { kind: 'json', value } };
  throw new Error(`${field} must be a string, an object, an array, or null`);
};

// Asset references in a string state (whole-value or embedded) become ordered
// parts; a structured state keeps its shape and carries the images its
// references resolved to.
const typesafeSystemOneState = (state: unknown, assetIndex: SystemOneAssetIndex): DecisionState => {
  if (typeof state === 'string') {
    const parts = splitSystemOneTextWithAssets(state, assetIndex);
    return parts === null ? { kind: 'text', value: state } : { kind: 'parts', parts };
  }
  if (isJsonObject(state) || Array.isArray(state)) {
    const images = collectAssetImages(state, assetIndex);
    return { kind: 'json', value: state as Record<string, unknown> | readonly unknown[], ...(images.length === 0 ? {} : { images }) };
  }
  throw new Error('state must be a string, an object, or an array');
};

const typesafeSystemOneNoul = (name: string, value: Record<string, unknown>, assetIndex: SystemOneAssetIndex): DecisionNoulQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assetIndex);
  // `null` is the SDK's explicit "no criteria", equivalent to omitting it.
  if (value.criteria === undefined || value.criteria === null) return { type: 'noul', name, ...instructions };
  if (!isJsonObject(value.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
  const trueCriterion = value.criteria.true;
  const falseCriterion = value.criteria.false;
  if (trueCriterion !== undefined && typeof trueCriterion !== 'string' && !isJsonObject(trueCriterion) && !Array.isArray(trueCriterion)) {
    throw new Error(`questions.${name}.criteria.true must be a string, an object, or an array`);
  }
  if (falseCriterion !== undefined && typeof falseCriterion !== 'string' && !isJsonObject(falseCriterion) && !Array.isArray(falseCriterion)) {
    throw new Error(`questions.${name}.criteria.false must be a string, an object, or an array`);
  }
  return {
    type: 'noul',
    name,
    ...instructions,
    criteria: {
      ...(trueCriterion === undefined ? {} : { true: trueCriterion as DecisionDescription }),
      ...(falseCriterion === undefined ? {} : { false: falseCriterion as DecisionDescription }),
    },
  };
};

const typesafeSystemOneChoice = (name: string, value: Record<string, unknown>, assetIndex: SystemOneAssetIndex): DecisionChoiceQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assetIndex);
  if (!isJsonObject(value.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
  const options: DecisionChoiceOption[] = Object.entries(value.criteria).map(([option, description]) => {
    if (description === null) return { value: option };
    if (typeof description !== 'string' && !isJsonObject(description) && !Array.isArray(description)) {
      throw new Error(`questions.${name}.criteria.${option} must be a string, an object, an array, or null`);
    }
    return { value: option, description: description as DecisionDescription };
  });
  if (options.length < CHOICE_OPTION_MIN || options.length > CHOICE_OPTION_MAX) {
    throw new Error(`questions.${name}.criteria must have ${CHOICE_OPTION_MIN}-${CHOICE_OPTION_MAX} options`);
  }
  return { type: 'choice', name, ...instructions, options };
};

const typesafeSystemOneScore = (name: string, value: Record<string, unknown>, assetIndex: SystemOneAssetIndex): DecisionScoreQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assetIndex);
  if (!Array.isArray(value.criteria)) throw new Error(`questions.${name}.criteria must be an array of level descriptions`);
  if (value.criteria.length < SCORE_LEVEL_MIN || value.criteria.length > SCORE_LEVEL_MAX) {
    throw new Error(`questions.${name}.criteria must have ${SCORE_LEVEL_MIN}-${SCORE_LEVEL_MAX} levels`);
  }
  const levels: DecisionScoreLevel[] = value.criteria.map((level, index) => {
    if (typeof level !== 'string' && !isJsonObject(level) && !Array.isArray(level)) {
      throw new Error(`questions.${name}.criteria[${index}] must be a string, an object, or an array`);
    }
    return { label: level as DecisionDescription };
  });
  return { type: 'score', name, ...instructions, levels };
};

const parseSystemOneQuestion = (name: string, value: unknown, assetIndex: SystemOneAssetIndex): DecisionQuestion => {
  if (!isJsonObject(value)) throw new Error(`questions.${name} must be an object`);
  if (value.type === 'noul') return typesafeSystemOneNoul(name, value, assetIndex);
  if (value.type === 'choice') return typesafeSystemOneChoice(name, value, assetIndex);
  if (value.type === 'score') return typesafeSystemOneScore(name, value, assetIndex);
  throw new Error(`questions.${name}.type must be one of noul, choice, score`);
};

// The assets a question references where the canonical form has no place for
// an image: its criteria and its structured instructions.
const questionAssetReferences = (question: DecisionQuestion, assetIndex: SystemOneAssetIndex): Set<string> => {
  const found = new Set<string>();
  const walk = (value: unknown): void => walkAssetImages(value, assetIndex, reference => { found.add(reference); });
  if (question.instructions?.kind === 'json') walk(question.instructions.value);
  if (question.type === 'noul') {
    walk(question.criteria?.true);
    walk(question.criteria?.false);
  } else if (question.type === 'choice') {
    for (const option of question.options) walk(option.description);
  } else {
    for (const level of question.levels) {
      walk(level.label);
      walk(level.description);
    }
  }
  return found;
};

const validateSystemOneJsonAssets = (assets: unknown): void => {
  if (assets === undefined) return;
  if (!isJsonObject(assets)) throw new Error('assets must be an object keyed by reference');
  for (const [reference, entry] of Object.entries(assets)) {
    if (reference.trim().length === 0) throw new Error('assets reference key must be a non-empty string');
    if (!isJsonObject(entry)) throw new Error(`assets.${reference} must be an object`);
    if (entry.type !== undefined && entry.type !== 'image') {
      throw new Error(`assets.${reference}.type must be "image"`);
    }
    if (entry.part !== undefined) {
      throw new Error(`assets.${reference}.part requires a multipart/form-data request`);
    }
  }
};

const parseSystemOneRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  const unknownFields = Object.keys(value).filter(key => !SYSTEMONE_TOP_LEVEL_FIELDS.has(key));
  if (unknownFields.length > 0) throw new Error(`System One does not support ${unknownFields.join(', ')}`);
  validateSystemOneJsonAssets(value.assets);
  if (value.state === undefined) throw new Error('state is required');
  const assetIndex = buildSystemOneAssetIndex(value.assets);
  const state = typesafeSystemOneState(value.state, assetIndex);
  if (!isJsonObject(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions = Object.entries(value.questions).map(([name, entry]) => parseSystemOneQuestion(name, entry, assetIndex));
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  const uncarried = questions.flatMap(question => [...questionAssetReferences(question, assetIndex)].map(reference => ({ question: question.name, reference })));
  return {
    sourceProtocol: 'typesafe-systemone',
    raw: value,
    state,
    questions,
    uncarriedAssetReferences: uncarried,
  };
};

const readMultipartRequestJson = async (
  part: HttpMultipartPart,
  fileStore: LazyTextBlobStore | undefined,
): Promise<Record<string, unknown>> => {
  if (part.contentType !== undefined && !isJsonMediaType(part.contentType)) {
    throw new Error('System One multipart "request" part must have content type application/json');
  }
  let text: string;
  if (typeof part.value === 'string') {
    text = part.value;
  } else {
    const bytes = isLazyUploadedFile(part.value)
      ? await readLazyBase64Bytes(part.value.lazyBase64, fileStore)
      : part.value.bytes;
    try {
      text = systemOneFatalUtf8Decoder.decode(bytes);
    } catch {
      throw new Error('System One multipart "request" part must be valid UTF-8 JSON');
    }
  }
  let parsed: unknown;
  try {
    parsed = parseJSONWithRawNumbers(text);
  } catch {
    throw new Error('System One multipart "request" part must be valid JSON');
  }
  if (!isJsonObject(parsed)) throw new Error('Decision request body must be an object');
  return parsed;
};

type SystemOneMultipartImagePart =
  | { readonly kind: 'eager'; readonly bytes: Uint8Array }
  | { readonly kind: 'lazy'; readonly file: LazyUploadedFile };

const readMultipartImagePart = (part: HttpMultipartPart): SystemOneMultipartImagePart => {
  if (part.contentType !== undefined) {
    const essence = mediaTypeEssence(part.contentType);
    if (essence === null || !SYSTEMONE_MULTIPART_IMAGE_CONTENT_TYPES.has(essence)) {
      throw new Error(`System One multipart part ${JSON.stringify(part.name)} has unsupported content type ${JSON.stringify(part.contentType)}`);
    }
  }
  if (typeof part.value === 'string') {
    return { kind: 'eager', bytes: systemOneTextEncoder.encode(part.value) };
  }
  if (isLazyUploadedFile(part.value)) {
    return { kind: 'lazy', file: part.value };
  }
  return { kind: 'eager', bytes: part.value.bytes };
};

// Parses a TypeSafe System One `multipart/form-data` request (first part named
// `request` holding JSON, followed by unique image parts bound 1-to-1 to
// `assets[ref].part`) and lowers `part` assets into `data_base64` (eager
// base64 strings or streaming `LazyText` references) so both JSON-only System
// One upstreams and cross-dialect targets receive the images.
// https://docs.typesafe.ai/images#over-http
// https://api.typesafe.ai/openapi.json
export const parseSystemOneMultipartRequest = async (
  parts: readonly HttpMultipartPart[],
  fileStore?: LazyTextBlobStore,
): Promise<ParsedDecisionRequest> => {
  const first = parts[0];
  if (first === undefined) {
    throw new Error('System One multipart request must include a first part named "request"');
  }
  if (first.name !== 'request') {
    throw new Error('System One multipart request first part must be named "request"');
  }

  const body = await readMultipartRequestJson(first, fileStore);
  const imageParts = new Map<string, SystemOneMultipartImagePart>();
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.name.length === 0) {
      throw new Error(`System One multipart image part ${index} must have a non-empty name`);
    }
    if (part.name === 'request') {
      throw new Error('System One multipart part name "request" is reserved for the first part');
    }
    if (imageParts.has(part.name)) {
      throw new Error(`System One multipart part name ${JSON.stringify(part.name)} is duplicated`);
    }
    imageParts.set(part.name, readMultipartImagePart(part));
  }

  if (body.assets === undefined) {
    const unused = imageParts.keys().next();
    if (!unused.done) {
      throw new Error(`System One multipart part ${JSON.stringify(unused.value)} is not referenced by any asset`);
    }
    return parseDecisionRequest('typesafe-systemone', body);
  }
  if (!isJsonObject(body.assets)) throw new Error('assets must be an object keyed by reference');

  const claimedParts = new Set<string>();
  const normalizedAssetEntries: [string, unknown][] = [];
  for (const [reference, entry] of Object.entries(body.assets)) {
    if (reference.trim().length === 0) throw new Error('assets reference key must be a non-empty string');
    if (!isJsonObject(entry)) throw new Error(`assets.${reference} must be an object`);
    if (entry.type !== undefined && entry.type !== 'image') {
      throw new Error(`assets.${reference}.type must be "image"`);
    }
    if (entry.part === undefined) {
      normalizedAssetEntries.push([reference, entry]);
      continue;
    }
    if (typeof entry.part !== 'string' || entry.part.length === 0) {
      throw new Error(`assets.${reference}.part must be a non-empty string`);
    }
    if (entry.format !== undefined && entry.format !== 'png' && entry.format !== 'jpg' && entry.format !== 'jpeg') {
      throw new Error(`assets.${reference}.format must be one of png, jpg, jpeg`);
    }
    const image = imageParts.get(entry.part);
    if (image === undefined) {
      throw new Error(`assets.${reference} references missing multipart part ${JSON.stringify(entry.part)}`);
    }
    if (claimedParts.has(entry.part)) {
      throw new Error(`System One multipart part ${JSON.stringify(entry.part)} is referenced by more than one asset`);
    }
    claimedParts.add(entry.part);

    const headerBytes = image.kind === 'eager'
      ? image.bytes
      : await readLazyBase64PrefixBytes(image.file.lazyBase64, PNG_SIGNATURE.length, fileStore);
    const detectedFormat = detectSystemOneImageFormat(headerBytes);
    if (detectedFormat === undefined) {
      throw new Error(`System One multipart part ${JSON.stringify(entry.part)} must be a PNG or JPEG image`);
    }
    // Per TypeSafe's contract, `part` takes precedence over `data_base64`.
    normalizedAssetEntries.push([reference, {
      type: 'image',
      format: detectedFormat,
      data_base64: image.kind === 'eager' ? encodeBase64(image.bytes) : image.file.lazyBase64,
    }]);
  }

  for (const partName of imageParts.keys()) {
    if (!claimedParts.has(partName)) {
      throw new Error(`System One multipart part ${JSON.stringify(partName)} is not referenced by any asset`);
    }
  }

  return parseDecisionRequest('typesafe-systemone', {
    ...body,
    assets: Object.fromEntries(normalizedAssetEntries),
  });
};

// --- OpenAI request -> canonical ------------------------------------------

const OPENAI_TOP_LEVEL_FIELDS = new Set([
  'model', 'input', 'questions',
  // Caller-controlled fields this dialect supports; kept only in `raw` for a
  // same-protocol forward, not modelled canonically.
  'prompt_cache_key', 'prompt_cache_options', 'safety_identifier',
]);

const bounded = <T>(items: T[], field: string, min: number, max: number): readonly T[] => {
  if (items.length < min || items.length > max) throw new Error(`${field} must have ${min}-${max} entries`);
  return items;
};

// Choice values are typed in this dialect; a string and a boolean that read the
// same are distinct options.
const openAIChoiceOption = (value: unknown, field: string): DecisionChoiceOption => {
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  const option = value.value;
  if (typeof option !== 'string' && typeof option !== 'boolean') throw new Error(`${field}.value must be a string or boolean`);
  if (value.description !== undefined && typeof value.description !== 'string') throw new Error(`${field}.description must be a string`);
  return value.description === undefined ? { value: option } : { value: option, description: value.description };
};

const openAILevel = (value: unknown, field: string): DecisionScoreLevel => {
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  const label = requiredString(value.label, `${field}.label`);
  if (value.description !== undefined && typeof value.description !== 'string') throw new Error(`${field}.description must be a string`);
  return value.description === undefined ? { label } : { label, description: value.description };
};

const openAIQuestion = (value: unknown, index: number): DecisionQuestion => {
  if (!isJsonObject(value)) throw new Error(`questions[${index}] must be an object`);
  const name = requiredString(value.name, `questions[${index}].name`);
  const content = openAIContent(value.instructions, `questions[${index}].instructions`);
  const instructions: DecisionInstructions = typeof content === 'string' ? { kind: 'text', value: content } : { kind: 'parts', parts: content };
  if (value.type === 'predicate') return { type: 'noul', name, instructions };
  if (value.type === 'choice') {
    if (!Array.isArray(value.choices)) throw new Error(`questions[${index}].choices must be an array`);
    const options = value.choices.map((choice, choiceIndex) => openAIChoiceOption(choice, `questions[${index}].choices[${choiceIndex}]`));
    return { type: 'choice', name, instructions, options: bounded(options, `questions[${index}].choices`, CHOICE_OPTION_MIN, CHOICE_OPTION_MAX) };
  }
  if (value.type === 'score') {
    if (!Array.isArray(value.levels)) throw new Error(`questions[${index}].levels must be an array`);
    const levels = value.levels.map((level, levelIndex) => openAILevel(level, `questions[${index}].levels[${levelIndex}]`));
    return { type: 'score', name, instructions, levels: bounded(levels, `questions[${index}].levels`, SCORE_LEVEL_MIN, SCORE_LEVEL_MAX) };
  }
  throw new Error(`questions[${index}].type must be one of predicate, choice, score`);
};

const parseOpenAIDecisionsRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  const unknownFields = Object.keys(value).filter(key => !OPENAI_TOP_LEVEL_FIELDS.has(key));
  if (unknownFields.length > 0) throw new Error(`OpenAI Decisions does not support ${unknownFields.join(', ')}`);
  if (value.input === undefined) throw new Error('input is required');
  const state = openAIInputState(value.input);
  if (!Array.isArray(value.questions)) throw new Error('questions must be an array');
  const questions = value.questions.map((entry, index) => openAIQuestion(entry, index));
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  return { sourceProtocol: 'openai-decisions', raw: value, state, questions };
};

// --- Gemini request -> canonical ------------------------------------------

const GEMINI_TOP_LEVEL_FIELDS = new Set(['model', 'input', 'questions']);

// Question keys are caller-chosen identifiers the model never sees.
// https://aistudio.google.com/docs/decisions-api#request
const GEMINI_QUESTION_KEY = /^[A-Za-z0-9_-]{1,64}$/;

const isGeminiMediaType = (value: unknown): value is DecisionMediaPart['type'] =>
  value === 'image' || value === 'audio' || value === 'video' || value === 'document';

// An option ID is 1–128 characters and at most 512 UTF-8 bytes, with internal
// ASCII spaces allowed and no control characters or other spaces.
// https://aistudio.google.com/docs/decisions-api#limits
const isGeminiOptionKey = (key: string): boolean =>
  key.length > 0
  && Array.from(key).length <= 128
  && new TextEncoder().encode(key).length <= 512
  && !key.startsWith(' ')
  && !key.endsWith(' ')
  && !/[\p{Cc}\p{Zs}]/u.test(key.replaceAll(' ', ''));

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
};

const geminiTextBlock = (block: unknown, field: string): string => {
  if (!isJsonObject(block) || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error(`${field} must be a text content block`);
  }
  return block.text;
};

const geminiMediaPart = (block: Record<string, unknown>, field: string): DecisionMediaPart => {
  if (!isGeminiMediaType(block.type)) throw new Error(`${field}.type ${JSON.stringify(block.type)} is not supported`);
  const hasData = block.data !== undefined;
  const hasUri = block.uri !== undefined;
  if (hasData === hasUri) throw new Error(`${field} must carry exactly one of data or uri`);
  if (hasUri) return { type: block.type, source: { uri: requiredString(block.uri, `${field}.uri`) } };
  return {
    type: block.type,
    source: { data: requiredString(block.data, `${field}.data`), mimeType: requiredString(block.mime_type, `${field}.mime_type`) },
  };
};

// The API concatenates adjacent text blocks with no separator, so the
// canonical form reads a run of them as one text.
// https://aistudio.google.com/docs/decisions-api#input
const geminiInputState = (input: unknown): DecisionState => {
  if (typeof input === 'string') {
    if (input === '') throw new Error('input must not be empty');
    return { kind: 'text', value: input };
  }
  if (!Array.isArray(input)) {
    if (!isJsonObject(input)) throw new Error('input must be a string, a content block, or an array of content blocks');
    return geminiInputState([input]);
  }
  if (input.length === 0) throw new Error('input must not be empty');
  const parts: DecisionContentPart[] = [];
  for (const [index, block] of input.entries()) {
    const field = `input[${index}]`;
    if (!isJsonObject(block)) throw new Error(`${field} must be a content block`);
    if (block.type !== 'text') {
      parts.push(geminiMediaPart(block, field));
      continue;
    }
    const text = geminiTextBlock(block, field);
    const previous = parts.at(-1);
    if (previous?.type === 'text') previous.text += text;
    else parts.push({ type: 'text', text });
  }
  const only = parts[0];
  if (parts.length === 1 && only.type === 'text') {
    if (only.text === '') throw new Error('input must not be empty');
    return { kind: 'text', value: only.text };
  }
  return { kind: 'parts', parts };
};

// Instructions are text only, and at least one content block is required.
// https://aistudio.google.com/api-reference/decisions#Resource:Question
const geminiInstructions = (value: unknown, field: string): string => {
  if (value === undefined || value === null) throw new Error(`${field} is required`);
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return geminiTextBlock(value, field);
  if (value.length === 0) throw new Error(`${field} must contain at least one text block`);
  return value.map((block, index) => geminiTextBlock(block, `${field}[${index}]`)).join('');
};

const geminiNoulCriteria = (value: unknown, field: string): DecisionNoulQuestion['criteria'] => {
  if (value === undefined) return undefined;
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  const trueDescription = optionalString(value.true_description, `${field}.true_description`);
  const falseDescription = optionalString(value.false_description, `${field}.false_description`);
  if (trueDescription === undefined && falseDescription === undefined) return undefined;
  return {
    ...(trueDescription === undefined ? {} : { true: trueDescription }),
    ...(falseDescription === undefined ? {} : { false: falseDescription }),
  };
};

const geminiChoiceOptions = (value: unknown, field: string): readonly DecisionChoiceOption[] => {
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  const options = Object.entries(value).map(([key, description]): DecisionChoiceOption => {
    if (!isGeminiOptionKey(key)) throw new Error(`${field} key ${JSON.stringify(key)} is not a Gemini option ID`);
    if (typeof description !== 'string') throw new Error(`${field}.${key} must be a string`);
    // An empty description states that the option ID explains itself.
    // https://aistudio.google.com/docs/decisions-api#choice
    return description === '' ? { value: key } : { value: key, description };
  });
  return bounded(options, field, CHOICE_OPTION_MIN, CHOICE_OPTION_MAX);
};

const geminiScoreLevels = (value: unknown, field: string): readonly DecisionScoreLevel[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of level descriptions`);
  const levels = value.map((label, index): DecisionScoreLevel => {
    if (typeof label !== 'string' || label === '') throw new Error(`${field}[${index}] must be a non-empty string`);
    return { label };
  });
  return bounded(levels, field, SCORE_LEVEL_MIN, GEMINI_LEVEL_MAX);
};

const geminiQuestion = (name: string, value: unknown): DecisionQuestion => {
  if (!GEMINI_QUESTION_KEY.test(name)) throw new Error(`questions key ${JSON.stringify(name)} must be 1-64 characters of A-Z, a-z, 0-9, _ or -`);
  if (!isJsonObject(value)) throw new Error(`questions.${name} must be an object`);
  const instructions: DecisionInstructions = { kind: 'text', value: geminiInstructions(value.instructions, `questions.${name}.instructions`) };
  if (value.type === 'noul') {
    const criteria = geminiNoulCriteria(value.criteria, `questions.${name}.criteria`);
    return { type: 'noul', name, instructions, ...(criteria === undefined ? {} : { criteria }) };
  }
  if (value.type === 'choice') {
    return { type: 'choice', name, instructions, options: geminiChoiceOptions(value.criteria, `questions.${name}.criteria`) };
  }
  if (value.type === 'score') {
    return { type: 'score', name, instructions, levels: geminiScoreLevels(value.criteria, `questions.${name}.criteria`) };
  }
  throw new Error(`questions.${name}.type must be one of noul, choice, score`);
};

const parseGeminiDecisionsRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  const unknownFields = Object.keys(value).filter(key => !GEMINI_TOP_LEVEL_FIELDS.has(key));
  if (unknownFields.length > 0) throw new Error(`Gemini Decisions does not support ${unknownFields.join(', ')}`);
  if (value.input === undefined) throw new Error('input is required');
  const state = geminiInputState(value.input);
  if (!isJsonObject(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions = Object.entries(value.questions).map(([name, entry]) => geminiQuestion(name, entry));
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  if (questions.length > GEMINI_QUESTION_MAX) throw new Error(`questions must contain at most ${GEMINI_QUESTION_MAX} questions`);
  return { sourceProtocol: 'gemini-decisions', raw: value, state, questions };
};

export const parseDecisionRequest = (protocol: DecisionProtocol, value: unknown): ParsedDecisionRequest => {
  if (!isJsonObject(value)) throw new Error('Decision request body must be an object');
  const model = requiredString(value.model, 'model');
  switch (protocol) {
  case 'typesafe-systemone': return { model, request: parseSystemOneRequest(value) };
  case 'openai-decisions': return { model, request: parseOpenAIDecisionsRequest(value) };
  case 'gemini-decisions': return { model, request: parseGeminiDecisionsRequest(value) };
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- serialization --------------------------------------------------------

// Collects inline PNG/JPEG media parts into System One's top-level `assets` map
// and returns the generated reference string written into `state` or `instructions`.
interface SystemOneCarrier {
  assets: Record<string, unknown>;
  reference: (part: DecisionContentPart, index: number) => unknown;
}

const typesafeSystemOneCarrier = (): SystemOneCarrier => {
  const assets: Record<string, unknown> = {};
  let count = 0;
  return {
    assets,
    reference: (part, index) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'json') return part.data;
      const asset = systemOneAsset(part, index);
      if (!asset.ok) throw new Error(asset.reason);
      const ref = `image-${count++}`;
      assets[ref] = { type: 'image', format: asset.format, data_base64: asset.dataBase64 };
      return ref;
    },
  };
};

const typesafeSystemOneInstructionsValue = (instructions: DecisionInstructions, carrier: SystemOneCarrier): unknown => {
  if (instructions.kind === 'text') return instructions.value;
  if (instructions.kind === 'json') return instructions.value;
  return instructions.parts.map((part, index) => carrier.reference(part, index));
};

const typesafeSystemOneStateValue = (state: DecisionState, carrier: SystemOneCarrier): unknown => {
  if (state.kind === 'text') return state.value;
  // A structured state already carries its references; images lifted from it
  // ride alongside, so lower them into assets under fresh references.
  if (state.kind === 'json') {
    const images = state.images ?? [];
    if (images.length === 0) return state.value;
    return [...images.map((image, index) => carrier.reference(image, index)), state.value];
  }
  const mapped = state.parts.map((part, index) => carrier.reference(part, index));
  return mapped.length === 1 ? mapped[0] : mapped;
};

// A level is one entry in System One and Gemini, so an OpenAI label and
// description travel together as a structured value.
const levelEntry = (level: DecisionScoreLevel): DecisionDescription =>
  level.description === undefined ? level.label : { label: level.label, description: level.description };

const serializeSystemOne = (model: string, request: CanonicalDecisionRequest): Record<string, unknown> => {
  const carrier = typesafeSystemOneCarrier();
  const questions = Object.fromEntries(request.questions.map(question => {
    const instructions = question.instructions === undefined
      ? {}
      : { instructions: typesafeSystemOneInstructionsValue(question.instructions, carrier) };
    if (question.type === 'noul') {
      return [question.name, {
        type: 'noul',
        ...instructions,
        ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
      }];
    }
    if (question.type === 'choice') {
      return [question.name, {
        type: 'choice',
        ...instructions,
        criteria: Object.fromEntries(question.options.map(option => [String(option.value), option.description ?? null])),
      }];
    }
    return [question.name, {
      type: 'score',
      ...instructions,
      criteria: question.levels.map(levelEntry),
    }];
  }));
  const state = typesafeSystemOneStateValue(request.state, carrier);
  return {
    model,
    state,
    questions,
    ...(Object.keys(carrier.assets).length === 0 ? {} : { assets: carrier.assets }),
  };
};

const openAIMediaIncompatibility = (part: DecisionMediaPart, index: number): string | null => {
  if (part.type !== 'image') return `${part.type} evidence cannot reach an OpenAI Decisions target`;
  if ('uri' in part.source && !/^https?:\/\//i.test(part.source.uri)) {
    return `image ${index} must be a base64 data URL or an HTTP(S) URL to reach an OpenAI Decisions target`;
  }
  return null;
};

const openAIImageUrl = (part: DecisionMediaPart, index: number): TextValue => {
  const incompatibility = openAIMediaIncompatibility(part, index);
  if (incompatibility !== null) throw new Error(incompatibility);
  return 'data' in part.source
    ? lazy`data:${part.source.mimeType};base64,${part.source.data}`
    : part.source.uri;
};

const openAIContentParts = (parts: readonly DecisionContentPart[]): readonly Record<string, unknown>[] =>
  parts.map((part, index) => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    if (part.type === 'json') return { type: 'input_json', data: part.data };
    return { type: 'input_image', image_url: openAIImageUrl(part, index) };
  });

// A structured instruction has no OpenAI form, so it is sent as its JSON text.
const openAIInstructionsValue = (instructions: DecisionInstructions): unknown => {
  if (instructions.kind === 'text') return instructions.value;
  if (instructions.kind === 'json') return JSON.stringify(instructions.value);
  return openAIContentParts(instructions.parts);
};

const openAIStateValue = (state: DecisionState): unknown => {
  if (state.kind === 'text') return state.value;
  if (state.kind === 'json') {
    const images = state.images ?? [];
    if (images.length === 0) return state.value;
    return [{ role: 'user', content: [...images.map((image, index) => ({ type: 'input_image', image_url: openAIImageUrl(image, index) })), { type: 'input_json', data: state.value }] }];
  }
  return [{ role: 'user', content: openAIContentParts(state.parts) }];
};

// OpenAI's Decisions shape: `input`, an array of questions whose yes/no type is
// `predicate`, choice options as `{value, description?}`, and score levels as
// `{label, description?}`.
// https://developers.openai.com/api/docs/guides/decisions
const serializeOpenAIDecisions = (model: string, request: CanonicalDecisionRequest): Record<string, unknown> => ({
  model,
  input: openAIStateValue(request.state),
  questions: request.questions.map(question => {
    if (question.type === 'noul') {
      return {
        type: 'predicate',
        name: question.name,
        ...(question.instructions === undefined ? {} : { instructions: openAIInstructionsValue(question.instructions) }),
      };
    }
    if (question.type === 'choice') {
      return {
        type: 'choice',
        name: question.name,
        ...(question.instructions === undefined ? {} : { instructions: openAIInstructionsValue(question.instructions) }),
        choices: question.options.map(option => ({
          value: option.value,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
      };
    }
    return {
      type: 'score',
      name: question.name,
      ...(question.instructions === undefined ? {} : { instructions: openAIInstructionsValue(question.instructions) }),
      levels: question.levels.map(level => ({
        label: level.label,
        ...(level.description === undefined ? {} : { description: level.description }),
      })),
    };
  }),
});

const stateParts = (state: DecisionState): readonly DecisionContentPart[] =>
  state.kind === 'parts' ? state.parts : state.kind === 'json' ? state.images ?? [] : [];

const mediaIncompatibility = (
  parts: readonly DecisionContentPart[],
  reason: (part: DecisionMediaPart, index: number) => string | null,
): string | null => {
  for (const [index, part] of parts.entries()) {
    if (part.type === 'text' || part.type === 'json') continue;
    const incompatibility = reason(part, index);
    if (incompatibility !== null) return incompatibility;
  }
  return null;
};

const systemOnePartsIncompatibility = (parts: readonly DecisionContentPart[]): string | null =>
  mediaIncompatibility(parts, (part, index) => {
    const asset = systemOneAsset(part, index);
    return asset.ok ? null : asset.reason;
  });

const openAIPartsIncompatibility = (parts: readonly DecisionContentPart[]): string | null =>
  mediaIncompatibility(parts, openAIMediaIncompatibility);

// System One and Gemini both key options by string, so two typed values that
// read the same cannot be carried without merging them.
const choiceKeyCollision = (question: DecisionChoiceQuestion, label: string): string | null => {
  const seen = new Set<string>();
  for (const option of question.options) {
    const key = String(option.value);
    if (seen.has(key)) return `choice question ${question.name} has values that collapse to the same ${label}`;
    seen.add(key);
  }
  return null;
};

// Gemini reads structured data as text: its guide asks callers to serialize
// JSON and pass it as text so keys inside the payload stay plain data rather
// than content blocks.
// https://aistudio.google.com/docs/decisions-api#structured-data
const geminiText = (entry: DecisionEntry): string =>
  typeof entry === 'string' ? entry : JSON.stringify(entry);

const geminiMediaBlock = (part: DecisionMediaPart): Record<string, unknown> =>
  'data' in part.source
    ? { type: part.type, data: part.source.data, mime_type: part.source.mimeType }
    : { type: part.type, uri: part.source.uri };

const geminiContentBlock = (part: DecisionContentPart): Record<string, unknown> =>
  part.type === 'text'
    ? { type: 'text', text: part.text }
    : part.type === 'json'
      ? { type: 'text', text: geminiText(part.data) }
      : geminiMediaBlock(part);

const geminiMissingInstructions = (question: DecisionQuestion): string =>
  `question ${question.name} has no instructions, which Gemini Decisions requires`;

const geminiInstructionsValue = (question: DecisionQuestion): unknown => {
  const { instructions } = question;
  if (instructions === undefined) throw new Error(geminiMissingInstructions(question));
  if (instructions.kind === 'text') return instructions.value;
  if (instructions.kind === 'json') return geminiText(instructions.value);
  return instructions.parts.map(geminiContentBlock);
};

const geminiStateValue = (state: DecisionState): unknown => {
  if (state.kind === 'text') return state.value;
  if (state.kind === 'json') {
    const text = { type: 'text', text: geminiText(state.value) };
    const images = state.images ?? [];
    return images.length === 0 ? text : [...images.map(geminiMediaBlock), text];
  }
  return state.parts.map(geminiContentBlock);
};

const geminiNoulCriteriaValue = (criteria: NonNullable<DecisionNoulQuestion['criteria']>): Record<string, string> | undefined => {
  const descriptions = {
    ...(criteria.true === undefined ? {} : { true_description: geminiText(criteria.true) }),
    ...(criteria.false === undefined ? {} : { false_description: geminiText(criteria.false) }),
  };
  return Object.keys(descriptions).length === 0 ? undefined : descriptions;
};

// Gemini's Decisions shape: `input`, a map of questions whose yes/no type is
// `noul`, choice options keyed by option ID, and score levels as an array of
// descriptions.
// https://aistudio.google.com/docs/decisions-api#request
const serializeGeminiDecisions = (model: string, request: CanonicalDecisionRequest): Record<string, unknown> => ({
  model,
  input: geminiStateValue(request.state),
  questions: Object.fromEntries(request.questions.map(question => {
    const instructions = geminiInstructionsValue(question);
    if (question.type === 'noul') {
      const criteria = question.criteria === undefined
        ? undefined
        : geminiNoulCriteriaValue(question.criteria);
      return [question.name, { type: 'noul', instructions, ...(criteria === undefined ? {} : { criteria }) }];
    }
    if (question.type === 'choice') {
      return [question.name, {
        type: 'choice',
        instructions,
        criteria: Object.fromEntries(question.options.map(option => [
          String(option.value),
          option.description === undefined ? '' : geminiText(option.description),
        ])),
      }];
    }
    return [question.name, { type: 'score', instructions, criteria: question.levels.map(level => geminiText(levelEntry(level))) }];
  })),
});

export const decisionRequestIncompatibility = (
  targetProtocol: DecisionProtocol,
  request: CanonicalDecisionRequest,
): string | null => {
  if (request.sourceProtocol !== undefined && targetProtocol === request.sourceProtocol) return null;
  const uncarried = request.uncarriedAssetReferences?.[0];
  if (uncarried !== undefined) {
    return `question ${uncarried.question} references the image asset ${JSON.stringify(uncarried.reference)}, which only System One can express`;
  }
  switch (targetProtocol) {
  case 'openai-decisions':
    for (const question of request.questions) {
      // OpenAI's predicate has no criteria field, so the definitions of yes
      // and no would be lost.
      if (question.type === 'noul' && question.criteria !== undefined) {
        return `question ${question.name} defines noul criteria, which OpenAI Decisions cannot express`;
      }
      if (question.type === 'score' && question.levels.length > SCORE_LEVEL_MAX) {
        return `score question ${question.name} has ${question.levels.length} levels, and OpenAI Decisions allows at most ${SCORE_LEVEL_MAX}`;
      }
    }
    return openAIPartsIncompatibility(stateParts(request.state));
  case 'typesafe-systemone': {
    for (const question of request.questions) {
      if (question.type === 'choice') {
        const collision = choiceKeyCollision(question, 'System One label');
        if (collision !== null) return collision;
      }
      if (question.instructions?.kind === 'parts') {
        const incompatibility = systemOnePartsIncompatibility(question.instructions.parts);
        if (incompatibility !== null) return incompatibility;
      }
    }
    return systemOnePartsIncompatibility(stateParts(request.state));
  }
  case 'gemini-decisions': {
    if (request.questions.length > GEMINI_QUESTION_MAX) {
      return `the request has ${request.questions.length} questions, and Gemini Decisions allows at most ${GEMINI_QUESTION_MAX}`;
    }
    if (request.state.kind === 'text' && request.state.value === '') return 'empty text input cannot reach a Gemini Decisions target';
    // A Gemini media block carries either inline bytes or a URI. The
    // canonical URI form comes from an OpenAI image URL, which accepts HTTP(S)
    // URLs and files, and only the former is a Gemini-acceptable URI.
    for (const part of stateParts(request.state)) {
      if (part.type === 'text' || part.type === 'json' || !('uri' in part.source)) continue;
      if (!/^https?:\/\//i.test(part.source.uri)) {
        return `${part.type} URI ${JSON.stringify(part.source.uri)} cannot reach a Gemini Decisions target`;
      }
    }
    for (const question of request.questions) {
      if (!GEMINI_QUESTION_KEY.test(question.name)) return `question name ${JSON.stringify(question.name)} is not a Gemini question key`;
      if (question.instructions === undefined) return geminiMissingInstructions(question);
      if (question.instructions.kind === 'parts') {
        const media = question.instructions.parts.find(part => part.type !== 'text' && part.type !== 'json');
        if (media !== undefined) return `question ${question.name} has ${media.type} instructions, which Gemini Decisions cannot express`;
      }
      if (question.type === 'choice') {
        const collision = choiceKeyCollision(question, 'Gemini option ID');
        if (collision !== null) return collision;
        const invalid = question.options.find(option => !isGeminiOptionKey(String(option.value)));
        if (invalid !== undefined) return `choice question ${question.name} has option ${JSON.stringify(String(invalid.value))}, which is not a Gemini option ID`;
      }
      if (question.type === 'score' && question.levels.some(level => geminiText(levelEntry(level)) === '')) {
        return `score question ${question.name} has an empty level, which Gemini Decisions rejects`;
      }
    }
    return null;
  }
  default:
    targetProtocol satisfies never;
    throw new Error(`Unhandled decision protocol: ${targetProtocol as string}`);
  }
};

// A target on the client's own dialect receives the body as sent, so vendor
// extensions the canonical form does not model survive verbatim; only the
// model is replaced. A target on another dialect gets the canonical fields
// re-serialized into that dialect.
export const serializeDecisionRequest = (protocol: DecisionProtocol, model: string, request: CanonicalDecisionRequest): Record<string, unknown> => {
  const incompatibility = decisionRequestIncompatibility(protocol, request);
  if (incompatibility !== null) throw new Error(incompatibility);
  if (request.sourceProtocol !== undefined && protocol === request.sourceProtocol && request.raw !== undefined) {
    return { ...request.raw, model };
  }
  switch (protocol) {
  case 'typesafe-systemone': return serializeSystemOne(model, request);
  case 'openai-decisions': return serializeOpenAIDecisions(model, request);
  case 'gemini-decisions': return serializeGeminiDecisions(model, request);
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- response parsing -----------------------------------------------------

// `Object.fromEntries` defines each key as its own property, so a key such as
// `__proto__` survives instead of reaching the inherited setter.
const requiredNumberRecord = (value: unknown, field: string): Record<string, MaybeRaw<number>> => {
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, finiteNumber(entry, `${field}.${key}`)]));
};

// Every legend entry is kept: System One echoes the criteria value it was
// given, which may be a string, an object, or an array.
const entryRecord = (value: unknown): Record<string, DecisionEntry> | undefined =>
  isJsonObject(value) ? value as Record<string, DecisionEntry> : undefined;

const legendEntry = (legend: Record<string, DecisionEntry> | undefined, level: string): DecisionEntry | undefined =>
  legend !== undefined && Object.hasOwn(legend, level) ? legend[level] : undefined;

// System One and Gemini both key answers by question name and probabilities by
// option ID or level index. Both mark `confidence` and `probabilities`
// required on Choice and Score answers, so a missing one is a broken response
// rather than an answer without detail; Gemini marks `confidence` required on
// a Noul answer too, where the canonical form has no place for it, and marks
// `legend` required on a Score answer. System One also carries it; the OpenAI
// shape inlines each label instead.
// https://aistudio.google.com/api-reference/decisions#Resource:Answer
const mapAnswer = (name: string, value: unknown, protocol: 'typesafe-systemone' | 'gemini-decisions'): DecisionAnswer => {
  if (!isJsonObject(value)) throw new Error(`answers.${name} must be an object`);
  if (value.type === 'noul') {
    if (protocol === 'gemini-decisions') finiteNumber(value.confidence, `answers.${name}.confidence`);
    return { type: 'noul', name, noul: finiteNumber(value.noul, `answers.${name}.noul`) };
  }
  const confidence = finiteNumber(value.confidence, `answers.${name}.confidence`);
  if (value.type === 'choice') {
    const choice = requiredString(value.choice, `answers.${name}.choice`);
    const record = requiredNumberRecord(value.probabilities, `answers.${name}.probabilities`);
    return {
      type: 'choice',
      name,
      choice,
      confidence,
      probabilities: Object.entries(record).map(([option, probability]) => ({ value: option, probability })),
    };
  }
  if (value.type === 'score') {
    const score = finiteNumber(value.score, `answers.${name}.score`);
    const legend = entryRecord(value.legend);
    if (protocol === 'gemini-decisions' && legend === undefined) throw new Error(`answers.${name}.legend must be an object`);
    const record = requiredNumberRecord(value.probabilities, `answers.${name}.probabilities`);
    return {
      type: 'score',
      name,
      score,
      confidence,
      probabilities: Object.entries(record).map(([level, probability]) => {
        // OpenAI's per-level `label` is a string; a structured System One
        // criteria stays in `legend` and is not flattened into it.
        const label = legendEntry(legend, level);
        return {
          value: Number(level),
          ...(typeof label === 'string' ? { label } : {}),
          probability,
        };
      }),
      ...(legend === undefined ? {} : { legend }),
    };
  }
  throw new Error(`answers.${name}.type must be one of noul, choice, score`);
};

const parseSystemOneResponse = (body: Record<string, unknown>, usage: DecisionUsage): CanonicalDecisionResponse => {
  if (!isJsonObject(body.answers)) throw new Error('answers must be an object keyed by question name');
  return {
    raw: body,
    ...(typeof body.model === 'string' ? { model: body.model } : {}),
    answers: Object.entries(body.answers).map(([name, entry]) => mapAnswer(name, entry, 'typesafe-systemone')),
    usage,
  };
};

// A blocked prompt evaluated no question, so the response carries
// `prompt_feedback.block_reason` and no answers.
// https://aistudio.google.com/api-reference/decisions#Resource:PromptFeedback
const parseGeminiDecisionsResponse = (body: Record<string, unknown>, usage: DecisionUsage): CanonicalDecisionResponse => {
  const feedback = isJsonObject(body.prompt_feedback) ? body.prompt_feedback : undefined;
  const blockReason = optionalString(feedback?.block_reason, 'prompt_feedback.block_reason');
  if (blockReason !== undefined) {
    if (body.answers !== undefined && (!isJsonObject(body.answers) || Object.keys(body.answers).length > 0)) {
      throw new Error('answers must be empty when prompt_feedback.block_reason is set');
    }
    const blockMessage = optionalString(feedback?.block_reason_message, 'prompt_feedback.block_reason_message');
    return {
      raw: body,
      answers: [],
      blocked: { reason: blockReason, ...(blockMessage === undefined ? {} : { message: blockMessage }) },
      usage,
    };
  }
  if (!isJsonObject(body.answers)) throw new Error('answers must be an object keyed by question name');
  return {
    raw: body,
    answers: Object.entries(body.answers).map(([name, entry]) => mapAnswer(name, entry, 'gemini-decisions')),
    usage,
  };
};

// OpenAI marks `probabilities` required on Choice and Score answers, so a
// non-array is a broken response. A missing entry value type is likewise an
// upstream contract violation, not the absence of detail.
const openAITypedProbabilities = (value: unknown, field: string): readonly { value: string | boolean; probability: MaybeRaw<number> }[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((entry, index) => {
    if (!isJsonObject(entry)) throw new Error(`${field}[${index}] must be an object`);
    const raw = entry.value;
    if (typeof raw !== 'string' && typeof raw !== 'boolean') throw new Error(`${field}[${index}].value must be a string or boolean`);
    return { value: raw, probability: finiteNumber(entry.probability, `${field}[${index}].probability`) };
  });
};

const openAIScoreProbabilities = (value: unknown, field: string): readonly { value: number; label?: string; probability: MaybeRaw<number> }[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((entry, index) => {
    if (!isJsonObject(entry)) throw new Error(`${field}[${index}] must be an object`);
    const scoreValue = readFiniteJsonNumber(entry.value);
    if (scoreValue === undefined) throw new Error(`${field}[${index}].value must be a number`);
    if (entry.label !== undefined && typeof entry.label !== 'string') throw new Error(`${field}[${index}].label must be a string`);
    return {
      value: scoreValue,
      ...(entry.label === undefined ? {} : { label: entry.label }),
      probability: finiteNumber(entry.probability, `${field}[${index}].probability`),
    };
  });
};

const parseOpenAIDecisionsResponse = (body: Record<string, unknown>, usage: DecisionUsage): CanonicalDecisionResponse => {
  if (!Array.isArray(body.answers)) throw new Error('answers must be an array');
  const answers: DecisionAnswer[] = body.answers.map((entry, index) => {
    if (!isJsonObject(entry)) throw new Error(`answers[${index}] must be an object`);
    const name = requiredString(entry.name, 'answers[].name');
    // A refusal answers only its own question; the others still resolve, so it
    // is carried through as its own answer rather than failing the response. It
    // carries no probability, so it is decided before reading one.
    if (entry.type === 'refusal') return { type: 'refusal', name };
    if (entry.type === 'predicate') return { type: 'noul', name, noul: finiteNumber(entry.probability, `answers.${name}.probability`) };
    const confidence = finiteNumber(entry.confidence, `answers.${name}.confidence`);
    if (entry.type === 'choice') {
      const raw = entry.choice;
      if (typeof raw !== 'string' && typeof raw !== 'boolean') throw new Error(`answers.${name}.choice must be a string or boolean`);
      return {
        type: 'choice',
        name,
        choice: raw,
        confidence,
        probabilities: openAITypedProbabilities(entry.probabilities, `answers.${name}.probabilities`),
      };
    }
    if (entry.type === 'score') {
      const probabilities = openAIScoreProbabilities(entry.probabilities, `answers.${name}.probabilities`);
      // The OpenAI shape has no separate legend; derive it from the inline
      // labels so a same-dialect System One reader sees the level names.
      const legend: Record<string, string> = {};
      for (const level of probabilities) {
        if (level.label !== undefined) legend[String(level.value)] = level.label;
      }
      return {
        type: 'score',
        name,
        score: finiteNumber(entry.score, `answers.${name}.score`),
        confidence,
        probabilities,
        ...(Object.keys(legend).length === 0 ? {} : { legend }),
      };
    }
    throw new Error(`answers[${index}].type ${JSON.stringify(entry.type)} is not supported`);
  });
  return {
    raw: body,
    ...(typeof body.model === 'string' ? { model: body.model } : {}),
    answers,
    usage,
  };
};

// System One and OpenAI carry `input_tokens` and `output_tokens`, and an
// upstream may also report `input_tokens_details.{cached_tokens,
// cache_write_tokens}` as subsets of `input_tokens`. Gemini Decisions reports
// `total_input_tokens`, `total_cached_tokens`, and `total_output_tokens` on
// the same inclusive basis.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://aistudio.google.com/api-reference/decisions#Resource:CreateDecisionResponse
const parseDecisionUsage = (protocol: DecisionProtocol, body: Record<string, unknown>): DecisionUsage => {
  if (!isJsonObject(body.usage)) return {};
  const { usage } = body;
  if (protocol === 'gemini-decisions') {
    const inputTokens = readFiniteJsonNumber(usage.total_input_tokens);
    const cachedTokens = readFiniteJsonNumber(usage.total_cached_tokens);
    const outputTokens = readFiniteJsonNumber(usage.total_output_tokens);
    return {
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(cachedTokens === undefined ? {} : { cachedTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    };
  }
  const inputTokens = readFiniteJsonNumber(usage.input_tokens);
  const outputTokens = readFiniteJsonNumber(usage.output_tokens);
  const inputDetails = isJsonObject(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const cachedTokens = readFiniteJsonNumber(inputDetails?.cached_tokens);
  const cacheWriteTokens = readFiniteJsonNumber(inputDetails?.cache_write_tokens);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedTokens === undefined ? {} : { cachedTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
};

export const parseDecisionResponse = (protocol: DecisionProtocol, body: Record<string, unknown>): CanonicalDecisionResponse => {
  const usage = parseDecisionUsage(protocol, body);
  switch (protocol) {
  case 'typesafe-systemone': return parseSystemOneResponse(body, usage);
  case 'openai-decisions': return parseOpenAIDecisionsResponse(body, usage);
  case 'gemini-decisions': return parseGeminiDecisionsResponse(body, usage);
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- rendering ------------------------------------------------------------

const renderUsage = (response: CanonicalDecisionResponse, protocol: DecisionProtocol): Record<string, unknown> | undefined => {
  const { usage } = response;
  if (protocol === 'gemini-decisions') {
    if (usage.inputTokens === undefined && usage.cachedTokens === undefined && usage.outputTokens === undefined) return undefined;
    return {
      ...(usage.inputTokens === undefined ? {} : { total_input_tokens: usage.inputTokens }),
      ...(usage.cachedTokens === undefined ? {} : { total_cached_tokens: usage.cachedTokens }),
      ...(usage.outputTokens === undefined ? {} : { total_output_tokens: usage.outputTokens }),
    };
  }
  const inputDetails = protocol === 'openai-decisions' && (usage.cachedTokens !== undefined || usage.cacheWriteTokens !== undefined)
    ? {
        ...(usage.cachedTokens === undefined ? {} : { cached_tokens: usage.cachedTokens }),
        ...(usage.cacheWriteTokens === undefined ? {} : { cache_write_tokens: usage.cacheWriteTokens }),
      }
    : undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined && inputDetails === undefined) return undefined;
  return {
    ...(usage.inputTokens === undefined ? {} : { input_tokens: usage.inputTokens }),
    ...(inputDetails === undefined ? {} : { input_tokens_details: inputDetails }),
    ...(usage.outputTokens === undefined ? {} : { output_tokens: usage.outputTokens }),
  };
};

// Only Gemini Decisions reports a blocked prompt, so the other dialects have
// no way to say that no question was evaluated.
const blockedPromptError = (blocked: NonNullable<CanonicalDecisionResponse['blocked']>, dialect: string): Error =>
  new Error(`the upstream blocked the prompt under its input policy (${blocked.reason}${blocked.message === undefined ? '' : `: ${blocked.message}`}), which ${dialect} cannot express`);

const renderSystemOneResponse = (response: CanonicalDecisionResponse): Record<string, unknown> => {
  if (response.blocked !== undefined) throw blockedPromptError(response.blocked, 'System One');
  const answers = Object.fromEntries(response.answers.map(answer => {
    // System One defines no refusal answer, so it cannot be rendered there.
    if (answer.type === 'refusal') throw new Error(`answers.${answer.name} is a refusal, which System One cannot express`);
    if (answer.type === 'noul') return [answer.name, { type: 'noul', noul: answer.noul }];
    if (answer.type === 'choice') {
      return [answer.name, {
        type: 'choice',
        choice: String(answer.choice),
        confidence: answer.confidence,
        probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
      }];
    }
    return [answer.name, {
      type: 'score',
      score: answer.score,
      confidence: answer.confidence,
      probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
      ...(answer.legend === undefined ? {} : { legend: answer.legend }),
    }];
  }));
  const usage = renderUsage(response, 'typesafe-systemone');
  return {
    ...(response.model === undefined ? {} : { model: response.model }),
    answers,
    ...(usage === undefined ? {} : { usage }),
  };
};

const renderOpenAIDecisionsResponse = (response: CanonicalDecisionResponse): Record<string, unknown> => {
  if (response.blocked !== undefined) throw blockedPromptError(response.blocked, 'OpenAI Decisions');
  const answers = response.answers.map(answer => {
    if (answer.type === 'refusal') return { type: 'refusal', name: answer.name };
    if (answer.type === 'noul') return { type: 'predicate', name: answer.name, probability: answer.noul };
    if (answer.type === 'choice') {
      return {
        type: 'choice',
        name: answer.name,
        choice: answer.choice,
        confidence: answer.confidence,
        probabilities: answer.probabilities.map(entry => ({ value: entry.value, probability: entry.probability })),
      };
    }
    return {
      type: 'score',
      name: answer.name,
      score: answer.score,
      confidence: answer.confidence,
      probabilities: answer.probabilities.map(entry => ({ value: entry.value, ...(entry.label === undefined ? {} : { label: entry.label }), probability: entry.probability })),
    };
  });
  const usage = renderUsage(response, 'openai-decisions');
  return {
    ...(response.model === undefined ? {} : { model: response.model }),
    answers,
    ...(usage === undefined ? {} : { usage }),
  };
};

// The complement of a probability in decimal: binary floating point turns
// 1 - 0.07 into 0.9299999999999999.
const decimalComplement = (probability: number): number => {
  if (probability <= 0) return 1;
  if (probability >= 1) return 1 - probability;
  const [mantissa, exponent = '0'] = probability.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const places = fraction.length - Number(exponent);
  const numerator = 10n ** BigInt(places) - BigInt(`${whole}${fraction}`);
  const text = numerator.toString().padStart(places + 1, '0');
  return Number(`${text.slice(0, -places)}.${text.slice(-places)}`);
};

const renderGeminiDecisionsResponse = (response: CanonicalDecisionResponse): Record<string, unknown> => {
  const usage = renderUsage(response, 'gemini-decisions');
  if (response.blocked !== undefined) {
    return {
      answers: {},
      prompt_feedback: {
        block_reason: response.blocked.reason,
        ...(response.blocked.message === undefined ? {} : { block_reason_message: response.blocked.message }),
      },
      ...(usage === undefined ? {} : { usage }),
    };
  }
  const answers = Object.fromEntries(response.answers.map(answer => {
    if (answer.type === 'refusal') throw new Error(`answers.${answer.name} is a refusal, which Gemini Decisions cannot express`);
    if (answer.type === 'noul') {
      // The confidence of a yes/no answer is the probability of its more
      // likely outcome.
      // https://aistudio.google.com/docs/decisions-api#confidence
      const noul = typeof answer.noul === 'number' ? answer.noul : Number(answer.noul.rawJSON);
      return [answer.name, { type: 'noul', noul: answer.noul, confidence: Math.max(noul, decimalComplement(noul)) }];
    }
    if (answer.type === 'choice') {
      return [answer.name, {
        type: 'choice',
        choice: String(answer.choice),
        confidence: answer.confidence,
        probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
      }];
    }
    const levels = answer.probabilities.map(entry => {
      const level = String(entry.value);
      const label = legendEntry(answer.legend, level) ?? entry.label;
      return { level, probability: entry.probability, ...(label === undefined ? {} : { label: geminiText(label) }) };
    });
    return [answer.name, {
      type: 'score',
      score: answer.score,
      confidence: answer.confidence,
      probabilities: Object.fromEntries(levels.map(({ level, probability }) => [level, probability])),
      legend: Object.fromEntries(levels.flatMap(({ level, label }) => label === undefined ? [] : [[level, label]])),
    }];
  }));
  return { answers, ...(usage === undefined ? {} : { usage }) };
};

export const renderDecisionResponse = (protocol: DecisionProtocol, response: CanonicalDecisionResponse): Record<string, unknown> => {
  switch (protocol) {
  case 'typesafe-systemone': return renderSystemOneResponse(response);
  case 'openai-decisions': return renderOpenAIDecisionsResponse(response);
  case 'gemini-decisions': return renderGeminiDecisionsResponse(response);
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};
