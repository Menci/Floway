import { parseJsonNumber, readFiniteJsonNumber, type JsonNumber } from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';

// A decision request carries evidence and typed questions. Every dialect can
// hold text, JSON, and images, so the canonical form keeps all three; Gemini
// Decisions also reads audio, video, and documents, which it alone can
// express. A System One target additionally gates images behind a vendor
// header this gateway sends only through a custom upstream's ingress rules.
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
// both need; a URI stands for itself. Each dialect's own hint for how much
// detail to spend on a medium stays in the wire body, since no two dialects
// define the same one.
type DecisionMediaSource = { data: string; mimeType: string } | { uri: string };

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

// Instructions are text, an ordered content mix (the OpenAI shape), or any
// structured value. The array arm is ambiguous by itself: only the source
// dialect says whether it is a content-part list or a plain array, so
// serialization discriminates on `sourceProtocol`, never on the contents.
// https://docs.typesafe.ai/primitives#advanced-structure
type DecisionInstructions = DecisionDescription;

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
  // The ingress dialect the client spoke. A request forwards to a target on the
  // same dialect opaquely; across dialects it is serialized from the canonical
  // fields below.
  sourceProtocol: DecisionProtocol;
  // The wire body as received, so a same-protocol forward can preserve vendor
  // extensions the canonical form does not model.
  raw: Record<string, unknown>;
  state: DecisionState;
  questions: readonly DecisionQuestion[];
}

// Probabilities keep the upstream's own number token: a parsed JavaScript
// number would re-serialize `1.0` as `1` and a value beyond the double range as
// `null`, and a decision answer is exactly the place those digits matter.
interface DecisionNoulAnswer {
  type: 'noul';
  name: string;
  // Probability that the answer is yes. Noul has no separate confidence.
  noul: JsonNumber;
}

interface DecisionChoiceAnswer {
  type: 'choice';
  name: string;
  choice: string | boolean;
  // Both dialects mark these required on a Choice answer.
  confidence: JsonNumber;
  // One entry per supplied option, summing to 1.
  probabilities: readonly { value: string | boolean; probability: JsonNumber }[];
}

interface DecisionScoreAnswer {
  type: 'score';
  name: string;
  score: JsonNumber;
  // Both dialects mark these required on a Score answer.
  confidence: JsonNumber;
  // Level label keyed by level number. Every System One answer carries it; the
  // OpenAI shape has no separate legend and inlines each label instead.
  // System One echoes each level's criteria value verbatim, so a structured
  // criteria comes back structured.
  legend?: Record<string, DecisionEntry>;
  probabilities: readonly { value: number; label?: string; probability: JsonNumber }[];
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
  // question. Only Gemini Decisions reports this on a 2xx response.
  // https://aistudio.google.com/api-reference/decisions#Resource:CreateDecisionResponse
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} must be a non-empty string`);
  return value;
};

// Answer numbers keep their source token when the upstream body was parsed with
// `parseJSONWithRawNumbers`, so a probability re-serializes byte for byte.
const finiteNumber = (value: unknown, field: string): JsonNumber => parseJsonNumber(value, field);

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

// A System One image is an entry in a top-level `assets` map, referenced by a
// string written where the image belongs. This gateway reads the base64 PNG or
// JPEG form.
// https://docs.typesafe.ai/images
const typesafeSystemOneAssetImage = (reference: string, assets: unknown): DecisionMediaPart | undefined => {
  if (!isRecord(assets) || !Object.hasOwn(assets, reference)) return undefined;
  const asset = assets[reference];
  if (!isRecord(asset) || (asset.type !== undefined && asset.type !== 'image')) return undefined;
  const format = typeof asset.format === 'string' ? asset.format : 'png';
  const data = typeof asset.data_base64 === 'string' ? asset.data_base64 : '';
  return { type: 'image', source: { data, mimeType: `image/${format === 'jpg' ? 'jpeg' : format}` } };
};

// Every asset a structured value references, in encounter order, deduplicated.
const collectAssetImages = (value: unknown, assets: unknown): DecisionMediaPart[] => {
  const found: DecisionMediaPart[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (seen.has(node)) return;
      const image = typesafeSystemOneAssetImage(node, assets);
      if (image !== undefined) {
        seen.add(node);
        found.push(image);
      }
      return;
    }
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (isRecord(node)) { for (const item of Object.values(node)) walk(item); }
  };
  walk(value);
  return found;
};

type SystemOneImageAssetResult =
  | { readonly ok: true; readonly format: 'png' | 'jpg'; readonly dataBase64: string }
  | { readonly ok: false; readonly reason: string };

// System One names the two image formats it reads `png` and `jpg`.
const systemOneImageFormat = (mimeType: string): 'png' | 'jpg' | undefined => {
  if (!/^image\//i.test(mimeType)) return undefined;
  const subtype = mimeType.slice('image/'.length).toLowerCase();
  return subtype === 'png' ? 'png' : subtype === 'jpeg' || subtype === 'jpg' ? 'jpg' : undefined;
};

// Inline PNG or JPEG bytes become a System One asset. A URI has no asset
// form — the contract holds images by value only.
const systemOneAsset = (part: DecisionMediaPart, index: number): SystemOneImageAssetResult => {
  if (part.type !== 'image') return { ok: false, reason: `${part.type} evidence cannot reach a System One target` };
  if (!('data' in part.source)) {
    return { ok: false, reason: `image ${index} must be a base64 data URL to reach a System One target` };
  }
  const format = systemOneImageFormat(part.source.mimeType);
  if (format === undefined) {
    return { ok: false, reason: `image ${index} must be png or jpg to reach a System One target` };
  }
  return { ok: true, format, dataBase64: part.source.data.replace(/\s+/g, '') };
};

// --- OpenAI content parts -> canonical parts ------------------------------

const isImageDetail = (value: unknown): value is 'low' | 'high' | 'auto' | 'original' =>
  value === 'low' || value === 'high' || value === 'auto' || value === 'original';

// OpenAI takes a base64 data URL or a publicly accessible HTTP(S) URL; file
// IDs and other URI schemes are not supported.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
const openAIImageSource = (imageUrl: string, field: string): DecisionMediaSource => {
  if (!imageUrl.startsWith('data:')) return { uri: imageUrl };
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(imageUrl);
  if (match === null) throw new Error(`${field} must be a base64 data URL`);
  return { data: match[2]!, mimeType: match[1]! };
};

const openAIContentPart = (part: unknown, field: string): DecisionContentPart => {
  if (!isRecord(part)) throw new Error(`${field} must be an object`);
  if (part.type === 'input_text') return { type: 'text', text: requiredString(part.text, `${field}.text`) };
  if (part.type === 'input_image') {
    const detail = part.detail ?? undefined;
    if (detail !== undefined && !isImageDetail(detail)) throw new Error(`${field}.detail must be one of low, high, auto, original`);
    return { type: 'image', source: openAIImageSource(requiredString(part.image_url, `${field}.image_url`), `${field}.image_url`) };
  }
  if (part.type === 'input_json') {
    if (!isRecord(part.data) && !Array.isArray(part.data)) throw new Error(`${field}.data must be an object or an array`);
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
    if (!isRecord(item)) throw new Error(`input[${index}] must be an object`);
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
// rather than stringified into text the model would parse. A whole-string
// asset reference becomes that image. Omitted and null both mean "no
// instructions": both SDKs type it as optional and nullable, so a question may
// carry its whole meaning in `criteria`.
const typesafeSystemOneInstructions = (value: unknown, field: string, assets: unknown): { instructions?: DecisionInstructions } => {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    const image = typesafeSystemOneAssetImage(value, assets);
    return { instructions: image === undefined ? value : [image] };
  }
  if (isRecord(value)) return { instructions: value };
  if (Array.isArray(value)) return { instructions: value };
  throw new Error(`${field} must be a string, an object, an array, or null`);
};

// A whole-string asset reference becomes an image part; a structured state keeps
// its shape and carries the images its references resolved to.
const typesafeSystemOneState = (state: unknown, assets: unknown): DecisionState => {
  if (typeof state === 'string') {
    const image = typesafeSystemOneAssetImage(state, assets);
    return image === undefined ? { kind: 'text', value: state } : { kind: 'parts', parts: [image] };
  }
  if (isRecord(state) || Array.isArray(state)) {
    const images = collectAssetImages(state, assets);
    return { kind: 'json', value: state as Record<string, unknown> | readonly unknown[], ...(images.length === 0 ? {} : { images }) };
  }
  throw new Error('state must be a string, an object, or an array');
};

const typesafeSystemOneNoul = (name: string, value: Record<string, unknown>, assets: unknown): DecisionNoulQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assets);
  // `null` is the SDK's explicit "no criteria", equivalent to omitting it.
  if (value.criteria === undefined || value.criteria === null) return { type: 'noul', name, ...instructions };
  if (!isRecord(value.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
  const trueCriterion = value.criteria.true;
  const falseCriterion = value.criteria.false;
  if (trueCriterion !== undefined && typeof trueCriterion !== 'string' && !isRecord(trueCriterion) && !Array.isArray(trueCriterion)) {
    throw new Error(`questions.${name}.criteria.true must be a string, an object, or an array`);
  }
  if (falseCriterion !== undefined && typeof falseCriterion !== 'string' && !isRecord(falseCriterion) && !Array.isArray(falseCriterion)) {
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

const typesafeSystemOneChoice = (name: string, value: Record<string, unknown>, assets: unknown): DecisionChoiceQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assets);
  if (!isRecord(value.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
  const options: DecisionChoiceOption[] = Object.entries(value.criteria).map(([option, description]) => {
    if (description === null) return { value: option };
    if (typeof description !== 'string' && !isRecord(description) && !Array.isArray(description)) {
      throw new Error(`questions.${name}.criteria.${option} must be a string, an object, an array, or null`);
    }
    return { value: option, description: description as DecisionDescription };
  });
  if (options.length < CHOICE_OPTION_MIN || options.length > CHOICE_OPTION_MAX) {
    throw new Error(`questions.${name}.criteria must have ${CHOICE_OPTION_MIN}-${CHOICE_OPTION_MAX} options`);
  }
  return { type: 'choice', name, ...instructions, options };
};

const typesafeSystemOneScore = (name: string, value: Record<string, unknown>, assets: unknown): DecisionScoreQuestion => {
  const instructions = typesafeSystemOneInstructions(value.instructions, `questions.${name}.instructions`, assets);
  if (!Array.isArray(value.criteria)) throw new Error(`questions.${name}.criteria must be an array of level descriptions`);
  if (value.criteria.length < SCORE_LEVEL_MIN || value.criteria.length > SCORE_LEVEL_MAX) {
    throw new Error(`questions.${name}.criteria must have ${SCORE_LEVEL_MIN}-${SCORE_LEVEL_MAX} levels`);
  }
  const levels: DecisionScoreLevel[] = value.criteria.map((level, index) => {
    if (typeof level !== 'string' && !isRecord(level) && !Array.isArray(level)) {
      throw new Error(`questions.${name}.criteria[${index}] must be a string, an object, or an array`);
    }
    return { label: level as DecisionDescription };
  });
  return { type: 'score', name, ...instructions, levels };
};

const parseSystemOneQuestion = (name: string, value: unknown, assets: unknown): DecisionQuestion => {
  if (!isRecord(value)) throw new Error(`questions.${name} must be an object`);
  if (value.type === 'noul') return typesafeSystemOneNoul(name, value, assets);
  if (value.type === 'choice') return typesafeSystemOneChoice(name, value, assets);
  if (value.type === 'score') return typesafeSystemOneScore(name, value, assets);
  throw new Error(`questions.${name}.type must be one of noul, choice, score`);
};

const parseSystemOneRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  const unknownFields = Object.keys(value).filter(key => !SYSTEMONE_TOP_LEVEL_FIELDS.has(key));
  if (unknownFields.length > 0) throw new Error(`System One does not support ${unknownFields.join(', ')}`);
  if (value.state === undefined) throw new Error('state is required');
  const state = typesafeSystemOneState(value.state, value.assets);
  if (!isRecord(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions = Object.entries(value.questions).map(([name, entry]) => parseSystemOneQuestion(name, entry, value.assets));
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  return { sourceProtocol: 'typesafe-systemone', raw: value, state, questions };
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
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  const option = value.value;
  if (typeof option !== 'string' && typeof option !== 'boolean') throw new Error(`${field}.value must be a string or boolean`);
  if (value.description !== undefined && typeof value.description !== 'string') throw new Error(`${field}.description must be a string`);
  return value.description === undefined ? { value: option } : { value: option, description: value.description };
};

const openAILevel = (value: unknown, field: string): DecisionScoreLevel => {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  const label = requiredString(value.label, `${field}.label`);
  if (value.description !== undefined && typeof value.description !== 'string') throw new Error(`${field}.description must be a string`);
  return value.description === undefined ? { label } : { label, description: value.description };
};

const openAIQuestion = (value: unknown, index: number): DecisionQuestion => {
  if (!isRecord(value)) throw new Error(`questions[${index}] must be an object`);
  const name = requiredString(value.name, `questions[${index}].name`);
  const instructions = openAIContent(value.instructions, `questions[${index}].instructions`);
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
// https://aistudio.google.com/docs/decisions-api#limits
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
  if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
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
    if (!isRecord(input)) throw new Error('input must be a string, a content block, or an array of content blocks');
    return geminiInputState([input]);
  }
  if (input.length === 0) throw new Error('input must not be empty');
  const parts: DecisionContentPart[] = [];
  for (const [index, block] of input.entries()) {
    const field = `input[${index}]`;
    if (!isRecord(block)) throw new Error(`${field} must be a content block`);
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
  if (parts.length === 1 && only?.type === 'text') {
    if (only.text === '') throw new Error('input must not be empty');
    return { kind: 'text', value: only.text };
  }
  return { kind: 'parts', parts };
};

// Instructions are text only, and at least one content block is required.
// https://aistudio.google.com/docs/decisions-api#request
const geminiInstructions = (value: unknown, field: string): string => {
  if (value === undefined || value === null) throw new Error(`${field} is required`);
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return geminiTextBlock(value, field);
  if (value.length === 0) throw new Error(`${field} must contain at least one text block`);
  return value.map((block, index) => geminiTextBlock(block, `${field}[${index}]`)).join('');
};

const geminiNoulCriteria = (value: unknown, field: string): DecisionNoulQuestion['criteria'] => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  const trueDescription = optionalString(value.true_description, `${field}.true_description`);
  const falseDescription = optionalString(value.false_description, `${field}.false_description`);
  if (trueDescription === undefined && falseDescription === undefined) return undefined;
  return {
    ...(trueDescription === undefined ? {} : { true: trueDescription }),
    ...(falseDescription === undefined ? {} : { false: falseDescription }),
  };
};

const geminiChoiceOptions = (value: unknown, field: string): readonly DecisionChoiceOption[] => {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  const options = Object.entries(value).map(([key, description]): DecisionChoiceOption => {
    if (!isGeminiOptionKey(key)) throw new Error(`${field} key ${JSON.stringify(key)} is not a Gemini option ID`);
    if (typeof description !== 'string') throw new Error(`${field}.${key} must be a string`);
    // An empty description states that the option ID explains itself.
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
  if (!isRecord(value)) throw new Error(`questions.${name} must be an object`);
  const instructions = geminiInstructions(value.instructions, `questions.${name}.instructions`);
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
  if (!isRecord(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions = Object.entries(value.questions).map(([name, entry]) => geminiQuestion(name, entry));
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  if (questions.length > GEMINI_QUESTION_MAX) throw new Error(`questions must contain at most ${GEMINI_QUESTION_MAX} questions`);
  return { sourceProtocol: 'gemini-decisions', raw: value, state, questions };
};

export const parseDecisionRequest = (protocol: DecisionProtocol, value: unknown): ParsedDecisionRequest => {
  if (!isRecord(value)) throw new Error('Decision request body must be an object');
  const model = requiredString(value.model, 'model');
  switch (protocol) {
  case 'typesafe-systemone': return { model, request: parseSystemOneRequest(value) };
  case 'openai-decisions': return { model, request: parseOpenAIDecisionsRequest(value) };
  case 'gemini-decisions': return { model, request: parseGeminiDecisionsRequest(value) };
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- serialization --------------------------------------------------------

// System One gates images behind a vendor request header this gateway does not
// send, so an image cannot be lowered into that target at all: emitting an asset
// the upstream ignores would trade the image for a confident answer about its
// absence.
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

// A content-part list is lowered into assets; any other array is structured
// data the model reads as given, so only an OpenAI-sourced array is mapped.
const typesafeSystemOneInstructionsValue = (
  instructions: DecisionInstructions | undefined,
  carrier: SystemOneCarrier,
  sourceProtocol: DecisionProtocol,
): unknown => {
  if (instructions === undefined) return undefined;
  if (sourceProtocol !== 'openai-decisions' || !Array.isArray(instructions)) return instructions;
  return (instructions as readonly DecisionContentPart[]).map((part, index) => carrier.reference(part, index));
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

const serializeSystemOne = (model: string, request: CanonicalDecisionRequest): Record<string, unknown> => {
  const carrier = typesafeSystemOneCarrier();
  const questions = Object.fromEntries(request.questions.map(question => {
    if (question.type === 'noul') {
      return [question.name, {
        type: 'noul',
        ...(question.instructions === undefined ? {} : { instructions: typesafeSystemOneInstructionsValue(question.instructions, carrier, request.sourceProtocol) }),
        ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
      }];
    }
    if (question.type === 'choice') {
      const criteria: Record<string, DecisionEntry | null> = {};
      for (const option of question.options) {
        const key = String(option.value);
        // System One keys options by string, so two typed values that read the
        // same cannot be carried without merging them.
        if (Object.hasOwn(criteria, key)) throw new Error(`choice question ${question.name} has values that collapse to the same System One label`);
        criteria[key] = option.description ?? null;
      }
      return [question.name, {
        type: 'choice',
        ...(question.instructions === undefined ? {} : { instructions: typesafeSystemOneInstructionsValue(question.instructions, carrier, request.sourceProtocol) }),
        criteria,
      }];
    }
    return [question.name, {
      type: 'score',
      ...(question.instructions === undefined ? {} : { instructions: typesafeSystemOneInstructionsValue(question.instructions, carrier, request.sourceProtocol) }),
      criteria: question.levels.map(level => level.label),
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

const openAIImageUrl = (part: DecisionMediaPart, index: number): string => {
  const incompatibility = openAIMediaIncompatibility(part, index);
  if (incompatibility !== null) throw new Error(incompatibility);
  return 'data' in part.source ? `data:${part.source.mimeType};base64,${part.source.data}` : part.source.uri;
};

const openAIContentParts = (parts: readonly DecisionContentPart[]): readonly Record<string, unknown>[] =>
  parts.map((part, index) => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    if (part.type === 'json') return { type: 'input_json', data: part.data };
    return { type: 'input_image', image_url: openAIImageUrl(part, index) };
  });

// Only a content-part list becomes OpenAI parts; a structured instruction has
// no OpenAI form, so it is sent as its JSON text.
// Only an OpenAI-sourced request carries content parts; a System One array is
// structured data the model reads as given, so it is sent unchanged.
const openAIInstructions = (instructions: DecisionInstructions | undefined, sourceProtocol: DecisionProtocol): unknown => {
  if (instructions === undefined) return undefined;
  if (sourceProtocol !== 'openai-decisions' || !Array.isArray(instructions)) return instructions;
  return openAIContentParts(instructions as readonly DecisionContentPart[]);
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
        ...(question.instructions === undefined ? {} : { instructions: openAIInstructions(question.instructions, request.sourceProtocol) }),
      };
    }
    if (question.type === 'choice') {
      return {
        type: 'choice',
        name: question.name,
        ...(question.instructions === undefined ? {} : { instructions: openAIInstructions(question.instructions, request.sourceProtocol) }),
        choices: question.options.map(option => ({
          value: option.value,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
      };
    }
    return {
      type: 'score',
      name: question.name,
      ...(question.instructions === undefined ? {} : { instructions: openAIInstructions(question.instructions, request.sourceProtocol) }),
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

// Only an OpenAI-sourced request carries content parts; a System One array is
// structured data the model reads as given, which Gemini reads as its JSON
// text.
const geminiMissingInstructions = (question: DecisionQuestion): string =>
  `question ${question.name} has no instructions, which Gemini Decisions requires`;

const geminiInstructionsValue = (question: DecisionQuestion, sourceProtocol: DecisionProtocol): unknown => {
  const { instructions } = question;
  if (instructions === undefined) throw new Error(geminiMissingInstructions(question));
  if (typeof instructions === 'string') return instructions;
  if (sourceProtocol === 'openai-decisions' && Array.isArray(instructions)) {
    return (instructions as readonly DecisionContentPart[]).map(geminiContentBlock);
  }
  return geminiText(instructions);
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
    const instructions = geminiInstructionsValue(question, request.sourceProtocol);
    if (question.type === 'noul') {
      const criteria = question.criteria === undefined
        ? undefined
        : geminiNoulCriteriaValue(question.criteria);
      return [question.name, { type: 'noul', instructions, ...(criteria === undefined ? {} : { criteria }) }];
    }
    if (question.type === 'choice') {
      const collision = choiceKeyCollision(question, 'Gemini option ID');
      if (collision !== null) throw new Error(collision);
      const criteria: Record<string, string> = {};
      for (const option of question.options) {
        criteria[String(option.value)] = option.description === undefined
          ? ''
          : geminiText(option.description);
      }
      return [question.name, { type: 'choice', instructions, criteria }];
    }
    return [question.name, { type: 'score', instructions, criteria: question.levels.map(level => geminiText(level.label)) }];
  })),
});

export const decisionRequestIncompatibility = (
  targetProtocol: DecisionProtocol,
  request: CanonicalDecisionRequest,
): string | null => {
  if (targetProtocol === request.sourceProtocol) return null;
  switch (targetProtocol) {
  case 'openai-decisions':
    for (const question of request.questions) {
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
      if (request.sourceProtocol === 'openai-decisions' && Array.isArray(question.instructions)) {
        const incompatibility = systemOnePartsIncompatibility(question.instructions as readonly DecisionContentPart[]);
        if (incompatibility !== null) return incompatibility;
      }
    }
    return systemOnePartsIncompatibility(stateParts(request.state));
  }
  case 'gemini-decisions': {
    for (const question of request.questions) {
      if (question.instructions === undefined) return geminiMissingInstructions(question);
      if (request.sourceProtocol === 'openai-decisions' && Array.isArray(question.instructions)) {
        const media = (question.instructions as readonly DecisionContentPart[]).find(part => part.type !== 'text' && part.type !== 'json');
        if (media !== undefined) return `question ${question.name} has ${media.type} instructions, which Gemini Decisions cannot express`;
      }
      if (question.type === 'choice') {
        const collision = choiceKeyCollision(question, 'Gemini option ID');
        if (collision !== null) return collision;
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
  if (protocol === request.sourceProtocol) return { ...request.raw, model };
  switch (protocol) {
  case 'typesafe-systemone': return serializeSystemOne(model, request);
  case 'openai-decisions': return serializeOpenAIDecisions(model, request);
  case 'gemini-decisions': return serializeGeminiDecisions(model, request);
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- response parsing -----------------------------------------------------

const optionalNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const requiredNumberRecord = (value: unknown, field: string): Record<string, number> => {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  return numberRecord(value) ?? {};
};

const numberRecord = (value: unknown): Record<string, number> | undefined => {
  if (!isRecord(value)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) out[key] = entry;
  }
  return out;
};

// Every legend entry is kept: System One echoes the criteria value it was
// given, which may be a string, an object, or an array.
const entryRecord = (value: unknown): Record<string, DecisionEntry> | undefined =>
  isRecord(value) ? value as Record<string, DecisionEntry> : undefined;

// System One and Gemini both key answers by question name and probabilities by
// option ID or level index. Both mark `confidence` and `probabilities`
// required on Choice and Score answers, so a missing one is a broken response
// rather than an answer without detail; Gemini marks `confidence` required on
// a Noul answer too, where the canonical form has no place for it. System One
// also carries a separate `legend`; the OpenAI shape inlines each label
// instead.
// https://aistudio.google.com/api-reference/decisions#Resource:Answer
const mapAnswer = (name: string, value: unknown, { noulConfidence }: { readonly noulConfidence: boolean }): DecisionAnswer => {
  if (!isRecord(value)) throw new Error(`answers.${name} must be an object`);
  if (value.type === 'noul') {
    if (noulConfidence) finiteNumber(value.confidence, `answers.${name}.confidence`);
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
    const record = requiredNumberRecord(value.probabilities, `answers.${name}.probabilities`);
    return {
      type: 'score',
      name,
      score,
      confidence,
      probabilities: Object.entries(record).map(([level, probability]) => {
        // OpenAI's per-level `label` is a string; a structured System One
        // criteria stays in `legend` and is not flattened into it.
        const label = legend?.[level];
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
  if (!isRecord(body.answers)) throw new Error('answers must be an object keyed by question name');
  return {
    raw: body,
    ...(typeof body.model === 'string' ? { model: body.model } : {}),
    answers: Object.entries(body.answers).map(([name, entry]) => mapAnswer(name, entry, { noulConfidence: false })),
    usage,
  };
};

// A blocked prompt evaluated no question, so its 2xx response carries
// `prompt_feedback.block_reason` in place of answers.
// https://aistudio.google.com/api-reference/decisions#Resource:PromptFeedback
const parseGeminiDecisionsResponse = (body: Record<string, unknown>, usage: DecisionUsage): CanonicalDecisionResponse => {
  const feedback = isRecord(body.prompt_feedback) ? body.prompt_feedback : undefined;
  const blockReason = optionalString(feedback?.block_reason, 'prompt_feedback.block_reason');
  if (blockReason !== undefined) {
    if (body.answers !== undefined && (!isRecord(body.answers) || Object.keys(body.answers).length > 0)) {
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
  if (!isRecord(body.answers)) throw new Error('answers must be an object keyed by question name');
  return {
    raw: body,
    answers: Object.entries(body.answers).map(([name, entry]) => mapAnswer(name, entry, { noulConfidence: true })),
    usage,
  };
};

// OpenAI marks `probabilities` required on Choice and Score answers, so a
// non-array is a broken response. A missing entry value type is likewise an
// upstream contract violation, not the absence of detail.
const openAITypedProbabilities = (value: unknown, field: string): readonly { value: string | boolean; probability: JsonNumber }[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${field}[${index}] must be an object`);
    const raw = entry.value;
    if (typeof raw !== 'string' && typeof raw !== 'boolean') throw new Error(`${field}[${index}].value must be a string or boolean`);
    return { value: raw, probability: finiteNumber(entry.probability, `${field}[${index}].probability`) };
  });
};

const openAIScoreProbabilities = (value: unknown, field: string): readonly { value: number; label?: string; probability: JsonNumber }[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`${field}[${index}] must be an object`);
    if (typeof entry.value !== 'number') throw new Error(`${field}[${index}].value must be a number`);
    if (entry.label !== undefined && typeof entry.label !== 'string') throw new Error(`${field}[${index}].label must be a string`);
    return {
      value: entry.value,
      ...(entry.label === undefined ? {} : { label: entry.label }),
      probability: finiteNumber(entry.probability, `${field}[${index}].probability`),
    };
  });
};

const parseOpenAIDecisionsResponse = (body: Record<string, unknown>, usage: DecisionUsage): CanonicalDecisionResponse => {
  if (!Array.isArray(body.answers)) throw new Error('answers must be an array');
  const answers: DecisionAnswer[] = body.answers.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`answers[${index}] must be an object`);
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

// System One and OpenAI carry `input_tokens` and `output_tokens`; OpenAI
// Decisions also reports `input_tokens_details.{cached_tokens,
// cache_write_tokens}` as subsets of `input_tokens`. Gemini Decisions reports
// `total_input_tokens`, `total_cached_tokens`, and `total_output_tokens` on
// the same inclusive basis.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://aistudio.google.com/api-reference/decisions#Resource:CreateDecisionResponse
const parseDecisionUsage = (body: Record<string, unknown>): DecisionUsage => {
  if (!isRecord(body.usage)) return {};
  const { usage } = body;
  const inputTokens = optionalNumber(usage.input_tokens) ?? optionalNumber(usage.total_input_tokens);
  const outputTokens = optionalNumber(usage.output_tokens) ?? optionalNumber(usage.total_output_tokens);
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const cachedTokens = optionalNumber(inputDetails?.cached_tokens) ?? optionalNumber(usage.total_cached_tokens);
  const cacheWriteTokens = optionalNumber(inputDetails?.cache_write_tokens);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedTokens === undefined ? {} : { cachedTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  };
};

export const parseDecisionResponse = (protocol: DecisionProtocol, body: Record<string, unknown>): CanonicalDecisionResponse => {
  const usage = parseDecisionUsage(body);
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
  const answers: Record<string, unknown> = {};
  for (const answer of response.answers) {
    // System One defines no refusal answer, so it cannot be rendered there.
    if (answer.type === 'refusal') throw new Error(`answers.${answer.name} is a refusal, which System One cannot express`);
    if (answer.type === 'noul') {
      answers[answer.name] = { type: 'noul', noul: answer.noul };
    } else if (answer.type === 'choice') {
      answers[answer.name] = {
        type: 'choice',
        choice: String(answer.choice),
        confidence: answer.confidence,
        probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
      };
    } else {
      answers[answer.name] = {
        type: 'score',
        score: answer.score,
        confidence: answer.confidence,
        probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
        ...(answer.legend === undefined ? {} : { legend: answer.legend }),
      };
    }
  }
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
  const answers: Record<string, unknown> = {};
  for (const answer of response.answers) {
    if (answer.type === 'refusal') throw new Error(`answers.${answer.name} is a refusal, which Gemini Decisions cannot express`);
    if (answer.type === 'noul') {
      // The confidence of a yes/no answer is the probability of its more
      // likely outcome.
      // https://aistudio.google.com/docs/decisions-api#confidence
      const noul = readFiniteJsonNumber(answer.noul);
      if (noul === undefined) throw new Error(`answers.${answer.name}.noul must be a finite number`);
      answers[answer.name] = { type: 'noul', noul: answer.noul, confidence: Math.max(noul, 1 - noul) };
    } else if (answer.type === 'choice') {
      answers[answer.name] = {
        type: 'choice',
        choice: String(answer.choice),
        confidence: answer.confidence,
        probabilities: Object.fromEntries(answer.probabilities.map(entry => [String(entry.value), entry.probability])),
      };
    } else {
      const probabilities: Record<string, JsonNumber> = {};
      const legend: Record<string, string> = {};
      for (const entry of answer.probabilities) {
        const level = String(entry.value);
        probabilities[level] = entry.probability;
        const label = answer.legend?.[level] ?? entry.label;
        if (label !== undefined) legend[level] = geminiText(label);
      }
      answers[answer.name] = { type: 'score', score: answer.score, confidence: answer.confidence, probabilities, legend };
    }
  }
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
