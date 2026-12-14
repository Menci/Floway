import { parseJsonNumber, type JsonNumber } from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';

// A decision request carries evidence and typed questions. Both dialects can
// hold text, JSON, and images, so the canonical form keeps all three. A System
// One target additionally gates images behind a vendor header this gateway
// sends only through a custom upstream's ingress rules.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://docs.typesafe.ai/images
export interface DecisionTextPart {
  type: 'text';
  text: string;
}

export interface DecisionImagePart {
  type: 'image';
  // A base64 data URL or a publicly accessible HTTP(S) URL. File IDs are not
  // supported by either dialect.
  imageUrl: string;
  detail?: 'low' | 'high' | 'auto' | 'original';
}

export interface DecisionJsonPart {
  type: 'json';
  data: Record<string, unknown> | readonly unknown[];
}

export type DecisionContentPart = DecisionTextPart | DecisionImagePart | DecisionJsonPart;

// The evidence the questions are asked about. `text` and `json` are the two
// single-value forms System One accepts directly; `parts` keeps an ordered mix
// including images.
export type DecisionState =
  | { kind: 'text'; value: string }
  | { kind: 'json'; value: Record<string, unknown> | readonly unknown[]; images?: readonly DecisionImagePart[] }
  | { kind: 'parts'; parts: readonly DecisionContentPart[] };

// Anywhere a description goes — a question's instructions, a Choice option's
// description, a Score level, or a Noul's criteria — System One accepts text,
// a JSON object, a JSON array, or null, and reads structure as given. Both
// official SDKs type it identically:
// https://github.com/typesafe-ai/typesafe-typescript/blob/main/src/types.ts
// `type EntryType = string | Asset | TextWithAssets | { [key: string]:
//  ContentValue } | ContentValue[] | null`
export type DecisionEntry = string | Record<string, unknown> | readonly unknown[] | null;

// Instructions are text, an ordered content mix (the OpenAI shape), or any
// structured value. The array arm is ambiguous by itself: only the source
// dialect says whether it is a content-part list or a plain array, so
// serialization discriminates on `sourceProtocol`, never on the contents.
// https://docs.typesafe.ai/primitives#advanced-structure
export type DecisionInstructions = DecisionEntry;

// Choice values are typed: the OpenAI contract defines value as string or
// boolean and treats `true` and `"true"` as distinct options. System One keys
// options by string, so a target on that dialect cannot represent a collision
// between the two.
export interface DecisionChoiceOption {
  value: string | boolean;
  description?: DecisionEntry;
}

export interface DecisionScoreLevel {
  // A level is the whole description System One scores against, so it carries
  // the same string-or-structure shape as any other description.
  label: DecisionEntry;
  description?: DecisionEntry;
}

export interface DecisionNoulQuestion {
  type: 'noul';
  name: string;
  // Omitted or null is legal: a question may carry its whole meaning in
  // `criteria`.
  instructions?: DecisionInstructions;
  criteria?: { true?: DecisionEntry; false?: DecisionEntry } | null;
}

export interface DecisionChoiceQuestion {
  type: 'choice';
  name: string;
  // Omitted or null is legal: a question may carry its whole meaning in
  // `criteria`.
  instructions?: DecisionInstructions;
  options: readonly DecisionChoiceOption[];
}

export interface DecisionScoreQuestion {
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

export type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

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
export interface DecisionNoulAnswer {
  type: 'noul';
  name: string;
  // Probability that the answer is yes. Noul has no separate confidence.
  noul: JsonNumber;
}

export interface DecisionChoiceAnswer {
  type: 'choice';
  name: string;
  choice: string | boolean;
  // Both dialects mark these required on a Choice answer.
  confidence: JsonNumber;
  // One entry per supplied option, summing to 1.
  probabilities: readonly { value: string | boolean; probability: JsonNumber }[];
}

export interface DecisionScoreAnswer {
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
export interface DecisionRefusalAnswer {
  type: 'refusal';
  name: string;
}

export type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer | DecisionRefusalAnswer;

export interface CanonicalDecisionResponse {
  raw: Record<string, unknown>;
  // The model id the upstream reports answering with, rendered back to the
  // client. It can differ from the Floway model id, since a provider may update
  // weights behind a stable alias.
  model?: string;
  answers: readonly DecisionAnswer[];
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

// --- System One assets ----------------------------------------------------

// A System One image is an entry in a top-level `assets` map, referenced by a
// string written where the image belongs. This gateway reads the base64 PNG or
// JPEG form.
// https://docs.typesafe.ai/images
const typesafeSystemOneAssetImage = (reference: string, assets: unknown): DecisionImagePart | undefined => {
  if (!isRecord(assets) || !Object.hasOwn(assets, reference)) return undefined;
  const asset = assets[reference];
  if (!isRecord(asset) || (asset.type !== undefined && asset.type !== 'image')) return undefined;
  const format = typeof asset.format === 'string' ? asset.format : 'png';
  const data = typeof asset.data_base64 === 'string' ? asset.data_base64 : '';
  return { type: 'image', imageUrl: `data:image/${format === 'jpg' ? 'jpeg' : format};base64,${data}` };
};

// Every asset a structured value references, in encounter order, deduplicated.
const collectAssetImages = (value: unknown, assets: unknown): DecisionImagePart[] => {
  const found: DecisionImagePart[] = [];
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

// A base64 data URL becomes a System One asset. An http(s) URL has no asset
// form — the contract holds images by value only.
const parseSystemOneDataUrlAsset = (imageUrl: string, index: number): SystemOneImageAssetResult => {
  const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,(.*)$/s.exec(imageUrl);
  if (match === null) {
    return { ok: false, reason: `image ${index} must be a base64 data URL to reach a System One target` };
  }
  const subtype = match[1].toLowerCase();
  const format = subtype === 'jpeg' ? 'jpg' : subtype;
  if (format !== 'png' && format !== 'jpg') {
    return { ok: false, reason: `image ${index} must be png or jpg to reach a System One target` };
  }
  return { ok: true, format, dataBase64: match[2].replace(/\s+/g, '') };
};

const dataUrlAsset = (imageUrl: string, index: number): { format: 'png' | 'jpg'; dataBase64: string } => {
  const parsed = parseSystemOneDataUrlAsset(imageUrl, index);
  if (!parsed.ok) throw new Error(parsed.reason);
  return { format: parsed.format, dataBase64: parsed.dataBase64 };
};

// --- OpenAI content parts -> canonical parts ------------------------------

const isImageDetail = (value: unknown): value is 'low' | 'high' | 'auto' | 'original' =>
  value === 'low' || value === 'high' || value === 'auto' || value === 'original';

const openAIContentPart = (part: unknown, field: string): DecisionContentPart => {
  if (!isRecord(part)) throw new Error(`${field} must be an object`);
  if (part.type === 'input_text') return { type: 'text', text: requiredString(part.text, `${field}.text`) };
  if (part.type === 'input_image') {
    const detail = part.detail ?? undefined;
    if (detail !== undefined && !isImageDetail(detail)) throw new Error(`${field}.detail must be one of low, high, auto, original`);
    return {
      type: 'image',
      imageUrl: requiredString(part.image_url, `${field}.image_url`),
      ...(detail === undefined ? {} : { detail }),
    };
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
      ...(trueCriterion === undefined ? {} : { true: trueCriterion as DecisionEntry }),
      ...(falseCriterion === undefined ? {} : { false: falseCriterion as DecisionEntry }),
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
    return { value: option, description: description as DecisionEntry };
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
    return { label: level as DecisionEntry };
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

export const parseDecisionRequest = (protocol: DecisionProtocol, value: unknown): ParsedDecisionRequest => {
  if (!isRecord(value)) throw new Error('Decision request body must be an object');
  const model = requiredString(value.model, 'model');
  switch (protocol) {
  case 'typesafe-systemone': return { model, request: parseSystemOneRequest(value) };
  case 'openai-decisions': return { model, request: parseOpenAIDecisionsRequest(value) };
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
      const { format, dataBase64 } = dataUrlAsset(part.imageUrl, index);
      const ref = `image-${count++}`;
      assets[ref] = { type: 'image', format, data_base64: dataBase64 };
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

const openAIContentParts = (parts: readonly DecisionContentPart[]): readonly Record<string, unknown>[] => parts.map(part => {
  if (part.type === 'text') return { type: 'input_text', text: part.text };
  if (part.type === 'image') return { type: 'input_image', image_url: part.imageUrl, ...(part.detail === undefined ? {} : { detail: part.detail }) };
  return { type: 'input_json', data: part.data };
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
    return [{ role: 'user', content: [...images.map(image => ({ type: 'input_image', image_url: image.imageUrl, ...(image.detail === undefined ? {} : { detail: image.detail }) })), { type: 'input_json', data: state.value }] }];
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

const systemOnePartsIncompatibility = (parts: readonly DecisionContentPart[]): string | null => {
  for (const [index, part] of parts.entries()) {
    if (part.type !== 'image') continue;
    const parsed = parseSystemOneDataUrlAsset(part.imageUrl, index);
    if (!parsed.ok) return parsed.reason;
  }
  return null;
};

const systemOneChoiceCollision = (question: DecisionChoiceQuestion): string | null => {
  const seen = new Set<string>();
  for (const option of question.options) {
    const key = String(option.value);
    // System One keys options by string, so two typed values that read the
    // same cannot be carried without merging them.
    if (seen.has(key)) return `choice question ${question.name} has values that collapse to the same System One label`;
    seen.add(key);
  }
  return null;
};

export const decisionRequestIncompatibility = (
  targetProtocol: DecisionProtocol,
  request: CanonicalDecisionRequest,
): string | null => {
  if (targetProtocol === request.sourceProtocol) return null;
  switch (targetProtocol) {
  case 'openai-decisions':
    return null;
  case 'typesafe-systemone': {
    for (const question of request.questions) {
      if (question.type === 'choice') {
        const collision = systemOneChoiceCollision(question);
        if (collision !== null) return collision;
      }
      if (request.sourceProtocol === 'openai-decisions' && Array.isArray(question.instructions)) {
        const incompatibility = systemOnePartsIncompatibility(question.instructions as readonly DecisionContentPart[]);
        if (incompatibility !== null) return incompatibility;
      }
    }
    if (request.state.kind === 'json') {
      const incompatibility = systemOnePartsIncompatibility(request.state.images ?? []);
      if (incompatibility !== null) return incompatibility;
    } else if (request.state.kind === 'parts') {
      const incompatibility = systemOnePartsIncompatibility(request.state.parts);
      if (incompatibility !== null) return incompatibility;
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

// Both dialects mark `confidence` and `probabilities` required on Choice and
// Score answers, so a missing one is a broken response rather than an answer
// without detail. System One also carries a separate `legend`; the OpenAI shape
// inlines each label instead.
const typesafeSystemOneAnswer = (name: string, value: unknown): DecisionAnswer => {
  if (!isRecord(value)) throw new Error(`answers.${name} must be an object`);
  if (value.type === 'noul') return { type: 'noul', name, noul: finiteNumber(value.noul, `answers.${name}.noul`) };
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
    answers: Object.entries(body.answers).map(([name, entry]) => typesafeSystemOneAnswer(name, entry)),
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

// Both dialects carry `input_tokens` and `output_tokens`; OpenAI Decisions
// also reports `input_tokens_details.{cached_tokens, cache_write_tokens}` as
// subsets of `input_tokens`.
// https://developers.openai.com/api/reference/resources/decisions/methods/create
export const parseDecisionUsage = (body: Record<string, unknown>): DecisionUsage => {
  if (!isRecord(body.usage)) return {};
  const inputTokens = optionalNumber(body.usage.input_tokens);
  const outputTokens = optionalNumber(body.usage.output_tokens);
  const inputDetails = isRecord(body.usage.input_tokens_details) ? body.usage.input_tokens_details : undefined;
  const cachedTokens = optionalNumber(inputDetails?.cached_tokens);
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
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};

// --- rendering ------------------------------------------------------------

const renderUsage = (response: CanonicalDecisionResponse, protocol: DecisionProtocol): Record<string, unknown> | undefined => {
  const { usage } = response;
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

const renderSystemOneResponse = (response: CanonicalDecisionResponse): Record<string, unknown> => {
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

export const renderDecisionResponse = (protocol: DecisionProtocol, response: CanonicalDecisionResponse): Record<string, unknown> => {
  switch (protocol) {
  case 'typesafe-systemone': return renderSystemOneResponse(response);
  case 'openai-decisions': return renderOpenAIDecisionsResponse(response);
  default: protocol satisfies never; throw new Error(`Unhandled decision protocol: ${protocol as string}`);
  }
};
