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

// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://docs.typesafe.ai/images
// https://aistudio.google.com/docs/decisions-api#input
// https://aistudio.google.com/docs/decisions-api#request
interface DecisionTextPart {
  type: 'text';
  text: string;
}

interface DecisionJsonPart {
  type: 'json';
  data: Record<string, unknown> | readonly unknown[];
}

type DecisionMediaSource = { data: TextValue; mimeType: string } | { uri: string };

interface DecisionMediaPart {
  type: 'image' | 'audio' | 'video' | 'document';
  source: DecisionMediaSource;
}

type DecisionContentPart = DecisionTextPart | DecisionJsonPart | DecisionMediaPart;

type DecisionState =
  | { kind: 'text'; value: string }
  | { kind: 'json'; value: Record<string, unknown> | readonly unknown[]; images?: readonly DecisionMediaPart[] }
  | { kind: 'parts'; parts: readonly DecisionContentPart[] };

// https://github.com/typesafe-ai/typesafe-typescript/blob/main/src/types.ts
type DecisionEntry = string | Record<string, unknown> | readonly unknown[] | null;
type DecisionDescription = Exclude<DecisionEntry, null>;

// https://docs.typesafe.ai/primitives#advanced-structure
type DecisionInstructions =
  | { kind: 'text'; value: string }
  | { kind: 'json'; value: Record<string, unknown> | readonly unknown[] }
  | { kind: 'parts'; parts: readonly DecisionContentPart[] };

interface DecisionChoiceOption {
  value: string | boolean;
  description?: DecisionDescription;
}

interface DecisionScoreLevel {
  label: DecisionDescription;
  description?: DecisionDescription;
}

interface DecisionNoulQuestion {
  type: 'noul';
  name: string;
  instructions?: DecisionInstructions;
  criteria?: { true?: DecisionDescription; false?: DecisionDescription };
}

interface DecisionChoiceQuestion {
  type: 'choice';
  name: string;
  instructions?: DecisionInstructions;
  options: readonly DecisionChoiceOption[];
}

interface DecisionScoreQuestion {
  type: 'score';
  name: string;
  instructions?: DecisionInstructions;
  levels: readonly DecisionScoreLevel[];
}

type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion;

export interface CanonicalDecisionRequest {
  sourceProtocol?: DecisionProtocol;
  raw?: Record<string, unknown>;
  state: DecisionState;
  questions: readonly DecisionQuestion[];
  // System One asset references inside criteria or structured instructions cannot be lifted to cross-dialect targets.
  // https://docs.typesafe.ai/images
  uncarriedAssetReferences?: readonly { question: string; reference: string }[];
}

// Probabilities preserve raw JSON number tokens so digits like 1.0 or out-of-double values round-trip verbatim.
interface DecisionNoulAnswer {
  type: 'noul';
  name: string;
  noul: MaybeRaw<number>;
}

interface DecisionChoiceAnswer {
  type: 'choice';
  name: string;
  choice: string | boolean;
  confidence: MaybeRaw<number>;
  probabilities: readonly { value: string | boolean; probability: MaybeRaw<number> }[];
}

interface DecisionScoreAnswer {
  type: 'score';
  name: string;
  score: MaybeRaw<number>;
  confidence: MaybeRaw<number>;
  legend?: Record<string, DecisionEntry>;
  probabilities: readonly { value: number; label?: string; probability: MaybeRaw<number> }[];
}

interface DecisionRefusalAnswer {
  type: 'refusal';
  name: string;
}

type DecisionAnswer = DecisionNoulAnswer | DecisionChoiceAnswer | DecisionScoreAnswer | DecisionRefusalAnswer;

export interface CanonicalDecisionResponse {
  raw: Record<string, unknown>;
  model?: string;
  answers: readonly DecisionAnswer[];
  // https://aistudio.google.com/api-reference/decisions#Resource:PromptFeedback
  blocked?: { reason: string; message?: string };
  readonly usage: DecisionUsage;
}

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

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
};

const isStructuredJson = (value: unknown): value is Record<string, unknown> | readonly unknown[] =>
  isJsonObject(value) || Array.isArray(value);

const isDecisionDescription = (value: unknown): value is DecisionDescription =>
  typeof value === 'string' || isStructuredJson(value);

const bounded = <T>(items: T[], field: string, min: number, max: number): readonly T[] => {
  if (items.length < min || items.length > max) throw new Error(`${field} must have ${min}-${max} entries`);
  return items;
};

const rejectUnknownTopLevel = (body: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void => {
  const unknown = Object.keys(body).filter(key => !allowed.has(key));
  if (unknown.length > 0) throw new Error(`${label} does not support ${unknown.join(', ')}`);
};

// https://developers.openai.com/api/reference/resources/decisions/methods/create
// https://docs.typesafe.ai/primitives/score
// https://aistudio.google.com/docs/decisions-api#limits
// OpenAI's stricter 2-255 choices and 2-10 levels bounds are applied to System One as well.
const CHOICE_MIN = 2;
const CHOICE_MAX = 255;
const SCORE_MIN = 2;
const SCORE_MAX = 10;
const GEMINI_LEVEL_MAX = 255;
const GEMINI_QUESTION_MAX = 1000;

const textEncoder = new TextEncoder();
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

// https://docs.typesafe.ai/images#over-http
const SYSTEMONE_MULTIPART_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'application/octet-stream']);
const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] as const;

// https://api.typesafe.ai/openapi.json
const detectSystemOneImageFormat = (bytes: Uint8Array): 'png' | 'jpeg' | undefined => {
  if (bytes.byteLength >= PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return 'png';
  return bytes.byteLength >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF ? 'jpeg' : undefined;
};

interface SystemOneAssetIndex {
  readonly byRef: ReadonlyMap<string, DecisionMediaPart>;
  readonly keysLongestFirst: readonly string[];
}

const buildSystemOneAssetIndex = (assets: unknown): SystemOneAssetIndex => {
  const byRef = new Map<string, DecisionMediaPart>();
  if (isJsonObject(assets)) {
    for (const [ref, asset] of Object.entries(assets)) {
      if (ref.length === 0 || !isJsonObject(asset) || (asset.type !== undefined && asset.type !== 'image')) continue;
      const format = typeof asset.format === 'string' ? asset.format : 'png';
      byRef.set(ref, {
        type: 'image',
        source: { data: isTextValue(asset.data_base64) ? asset.data_base64 : '', mimeType: `image/${format === 'jpg' ? 'jpeg' : format}` },
      });
    }
  }
  return { byRef, keysLongestFirst: [...byRef.keys()].sort((a, b) => b.length - a.length) };
};

// Whole values match first; in longer strings, references resolve left-to-right with longest-key tie-breaking.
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
      if (hit !== -1 && (bestIndex === -1 || hit < bestIndex || (hit === bestIndex && key.length > bestKey!.length))) {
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
  return scanSystemOneString(text, index, (_r, img) => parts.push(img), seg => parts.push({ type: 'text', text: seg })) ? parts : null;
};

const walkAssetImages = (value: unknown, index: SystemOneAssetIndex, visit: (ref: string, image: DecisionMediaPart) => void): void => {
  if (index.byRef.size === 0) return;
  if (typeof value === 'string') scanSystemOneString(value, index, visit);
  else if (Array.isArray(value)) for (const item of value) walkAssetImages(item, index, visit);
  else if (isJsonObject(value)) for (const item of Object.values(value)) walkAssetImages(item, index, visit);
};

// Emit jpeg rather than jpg so both TypeSafe and Microsoft Foundry (Microsoft-Decision-1.1) accept JPEG assets.
// https://api.typesafe.ai/openapi.json
// https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/introducing-microsoft-decision-1-1-build-faster-more-efficient-ai-applications-w/4573877
const systemOneAsset = (part: DecisionMediaPart, index: number): { readonly format: 'png' | 'jpeg'; readonly dataBase64: TextValue } | string => {
  if (part.type !== 'image') return `${part.type} evidence cannot reach a System One target`;
  if (!('data' in part.source)) return `image ${index} must be a base64 data URL to reach a System One target`;
  const subtype = /^image\/(.+)$/i.exec(part.source.mimeType)?.[1]?.toLowerCase();
  const format = subtype === 'png' ? 'png' : subtype === 'jpeg' || subtype === 'jpg' ? 'jpeg' : undefined;
  if (format === undefined) return `image ${index} must be png or jpg to reach a System One target`;
  return { format, dataBase64: isLazyText(part.source.data) ? part.source.data : part.source.data.replace(/\s+/g, '') };
};

const openAIContent = (content: unknown, field: string): readonly DecisionContentPart[] | string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) throw new Error(`${field} must be a string or a non-empty array of parts`);
  return content.map((part, index) => {
    const f = `${field}[${index}]`;
    if (!isJsonObject(part)) throw new Error(`${f} must be an object`);
    if (part.type === 'input_text') return { type: 'text', text: requiredString(part.text, `${f}.text`) };
    if (part.type === 'input_image') {
      const d = part.detail ?? undefined;
      if (d !== undefined && d !== 'low' && d !== 'high' && d !== 'auto' && d !== 'original') {
        throw new Error(`${f}.detail must be one of low, high, auto, original`);
      }
      const url = requiredString(part.image_url, `${f}.image_url`);
      if (!url.startsWith('data:')) return { type: 'image', source: { uri: url } };
      // https://www.rfc-editor.org/rfc/rfc2397
      const match = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is.exec(url);
      if (match === null) throw new Error(`${f}.image_url must be a base64 data URL`);
      return { type: 'image', source: { data: match[2]!, mimeType: match[1]! } };
    }
    if (part.type === 'input_json') {
      if (!isStructuredJson(part.data)) throw new Error(`${f}.data must be an object or an array`);
      return { type: 'json', data: part.data };
    }
    throw new Error(`${f}.type ${JSON.stringify(part.type)} is not supported`);
  });
};

const OPENAI_ROLES = new Set(['user', 'developer', 'system', 'assistant']);
const SYSTEMONE_FIELDS = new Set(['model', 'state', 'questions', 'assets']);
const OPENAI_FIELDS = new Set(['model', 'input', 'questions', 'prompt_cache_key', 'prompt_cache_options', 'safety_identifier']);
const GEMINI_FIELDS = new Set(['model', 'input', 'questions']);
const GEMINI_KEY = /^[A-Za-z0-9_-]{1,64}$/;

// https://aistudio.google.com/docs/decisions-api#limits
const isGeminiOptionKey = (key: string): boolean =>
  key.length > 0
  && Array.from(key).length <= 128
  && textEncoder.encode(key).length <= 512
  && !key.startsWith(' ')
  && !key.endsWith(' ')
  && !/[\p{Cc}\p{Zs}]/u.test(key.replaceAll(' ', ''));

const systemOneInstructions = (value: unknown, field: string, assets: SystemOneAssetIndex): { instructions?: DecisionInstructions } => {
  if (value == null) return {};
  if (typeof value === 'string') {
    const parts = splitSystemOneTextWithAssets(value, assets);
    return { instructions: parts === null ? { kind: 'text', value } : { kind: 'parts', parts } };
  }
  if (isStructuredJson(value)) return { instructions: { kind: 'json', value } };
  throw new Error(`${field} must be a string, an object, an array, or null`);
};

const parseSystemOneRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  rejectUnknownTopLevel(value, SYSTEMONE_FIELDS, 'System One');
  if (value.assets !== undefined) {
    if (!isJsonObject(value.assets)) throw new Error('assets must be an object keyed by reference');
    for (const [ref, entry] of Object.entries(value.assets)) {
      if (ref.trim().length === 0) throw new Error('assets reference key must be a non-empty string');
      if (!isJsonObject(entry)) throw new Error(`assets.${ref} must be an object`);
      if (entry.type !== undefined && entry.type !== 'image') throw new Error(`assets.${ref}.type must be "image"`);
      if (entry.part !== undefined) throw new Error(`assets.${ref}.part requires a multipart/form-data request`);
    }
  }
  if (value.state === undefined) throw new Error('state is required');
  const assetIndex = buildSystemOneAssetIndex(value.assets);
  let state: DecisionState;
  if (typeof value.state === 'string') {
    const parts = splitSystemOneTextWithAssets(value.state, assetIndex);
    state = parts === null ? { kind: 'text', value: value.state } : { kind: 'parts', parts };
  } else if (isStructuredJson(value.state)) {
    const images: DecisionMediaPart[] = [];
    const seen = new Set<string>();
    walkAssetImages(value.state, assetIndex, (ref, img) => {
      if (!seen.has(ref)) {
        seen.add(ref);
        images.push(img);
      }
    });
    state = { kind: 'json', value: value.state, ...(images.length === 0 ? {} : { images }) };
  } else {
    throw new Error('state must be a string, an object, or an array');
  }

  if (!isJsonObject(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions: DecisionQuestion[] = Object.entries(value.questions).map(([name, entry]) => {
    if (!isJsonObject(entry)) throw new Error(`questions.${name} must be an object`);
    const inst = systemOneInstructions(entry.instructions, `questions.${name}.instructions`, assetIndex);
    if (entry.type === 'noul') {
      if (entry.criteria == null) return { type: 'noul', name, ...inst };
      if (!isJsonObject(entry.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
      for (const k of ['true', 'false'] as const) {
        if (entry.criteria[k] !== undefined && !isDecisionDescription(entry.criteria[k])) {
          throw new Error(`questions.${name}.criteria.${k} must be a string, an object, or an array`);
        }
      }
      return {
        type: 'noul',
        name,
        ...inst,
        criteria: {
          ...(entry.criteria.true === undefined ? {} : { true: entry.criteria.true as DecisionDescription }),
          ...(entry.criteria.false === undefined ? {} : { false: entry.criteria.false as DecisionDescription }),
        },
      };
    }
    if (entry.type === 'choice') {
      if (!isJsonObject(entry.criteria)) throw new Error(`questions.${name}.criteria must be an object`);
      const options: DecisionChoiceOption[] = Object.entries(entry.criteria).map(([opt, desc]) => {
        if (desc === null) return { value: opt };
        if (!isDecisionDescription(desc)) throw new Error(`questions.${name}.criteria.${opt} must be a string, an object, an array, or null`);
        return { value: opt, description: desc };
      });
      if (options.length < CHOICE_MIN || options.length > CHOICE_MAX) {
        throw new Error(`questions.${name}.criteria must have ${CHOICE_MIN}-${CHOICE_MAX} options`);
      }
      return { type: 'choice', name, ...inst, options };
    }
    if (entry.type === 'score') {
      if (!Array.isArray(entry.criteria)) throw new Error(`questions.${name}.criteria must be an array of level descriptions`);
      if (entry.criteria.length < SCORE_MIN || entry.criteria.length > SCORE_MAX) {
        throw new Error(`questions.${name}.criteria must have ${SCORE_MIN}-${SCORE_MAX} levels`);
      }
      return {
        type: 'score',
        name,
        ...inst,
        levels: entry.criteria.map((level, i) => {
          if (!isDecisionDescription(level)) throw new Error(`questions.${name}.criteria[${i}] must be a string, an object, or an array`);
          return { label: level };
        }),
      };
    }
    throw new Error(`questions.${name}.type must be one of noul, choice, score`);
  });
  if (questions.length === 0) throw new Error('questions must contain at least one question');

  const uncarried = questions.flatMap(q => {
    const found = new Set<string>();
    const walk = (v: unknown): void => walkAssetImages(v, assetIndex, ref => {
      found.add(ref);
    });
    if (q.instructions?.kind === 'json') walk(q.instructions.value);
    if (q.type === 'noul') {
      walk(q.criteria?.true);
      walk(q.criteria?.false);
    } else if (q.type === 'choice') {
      for (const opt of q.options) walk(opt.description);
    } else {
      for (const lvl of q.levels) {
        walk(lvl.label);
        walk(lvl.description);
      }
    }
    return [...found].map(reference => ({ question: q.name, reference }));
  });
  return { sourceProtocol: 'typesafe-systemone', raw: value, state, questions, uncarriedAssetReferences: uncarried };
};

// https://docs.typesafe.ai/images#over-http
// https://api.typesafe.ai/openapi.json
export const parseSystemOneMultipartRequest = async (
  parts: readonly HttpMultipartPart[],
  fileStore?: LazyTextBlobStore,
): Promise<ParsedDecisionRequest> => {
  const first = parts[0];
  if (first === undefined) throw new Error('System One multipart request must include a first part named "request"');
  if (first.name !== 'request') throw new Error('System One multipart request first part must be named "request"');
  if (first.contentType !== undefined && !isJsonMediaType(first.contentType)) {
    throw new Error('System One multipart "request" part must have content type application/json');
  }
  let text: string;
  if (typeof first.value === 'string') {
    text = first.value;
  } else {
    const bytes = isLazyUploadedFile(first.value)
      ? await readLazyBase64Bytes(first.value.lazyBase64, fileStore)
      : first.value.bytes;
    try {
      text = fatalUtf8Decoder.decode(bytes);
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

  const imageParts = new Map<string, { readonly kind: 'eager'; readonly bytes: Uint8Array } | { readonly kind: 'lazy'; readonly file: LazyUploadedFile }>();
  for (let index = 1; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.name.length === 0) throw new Error(`System One multipart image part ${index} must have a non-empty name`);
    if (part.name === 'request') throw new Error('System One multipart part name "request" is reserved for the first part');
    if (imageParts.has(part.name)) throw new Error(`System One multipart part name ${JSON.stringify(part.name)} is duplicated`);
    if (part.contentType !== undefined) {
      const essence = mediaTypeEssence(part.contentType);
      if (essence === null || !SYSTEMONE_MULTIPART_TYPES.has(essence)) {
        throw new Error(`System One multipart part ${JSON.stringify(part.name)} has unsupported content type ${JSON.stringify(part.contentType)}`);
      }
    }
    imageParts.set(
      part.name,
      typeof part.value === 'string'
        ? { kind: 'eager', bytes: textEncoder.encode(part.value) }
        : isLazyUploadedFile(part.value)
          ? { kind: 'lazy', file: part.value }
          : { kind: 'eager', bytes: part.value.bytes },
    );
  }

  if (parsed.assets === undefined) {
    const unused = imageParts.keys().next();
    if (!unused.done) throw new Error(`System One multipart part ${JSON.stringify(unused.value)} is not referenced by any asset`);
    return parseDecisionRequest('typesafe-systemone', parsed);
  }
  if (!isJsonObject(parsed.assets)) throw new Error('assets must be an object keyed by reference');

  const claimed = new Set<string>();
  const normalizedAssets: [string, unknown][] = [];
  for (const [ref, entry] of Object.entries(parsed.assets)) {
    if (ref.trim().length === 0) throw new Error('assets reference key must be a non-empty string');
    if (!isJsonObject(entry)) throw new Error(`assets.${ref} must be an object`);
    if (entry.type !== undefined && entry.type !== 'image') throw new Error(`assets.${ref}.type must be "image"`);
    if (entry.part === undefined) {
      normalizedAssets.push([ref, entry]);
      continue;
    }
    if (typeof entry.part !== 'string' || entry.part.length === 0) throw new Error(`assets.${ref}.part must be a non-empty string`);
    if (entry.format !== undefined && entry.format !== 'png' && entry.format !== 'jpg' && entry.format !== 'jpeg') {
      throw new Error(`assets.${ref}.format must be one of png, jpg, jpeg`);
    }
    const image = imageParts.get(entry.part);
    if (image === undefined) throw new Error(`assets.${ref} references missing multipart part ${JSON.stringify(entry.part)}`);
    if (claimed.has(entry.part)) throw new Error(`System One multipart part ${JSON.stringify(entry.part)} is referenced by more than one asset`);
    claimed.add(entry.part);

    const header = image.kind === 'eager'
      ? image.bytes
      : await readLazyBase64PrefixBytes(image.file.lazyBase64, PNG_SIGNATURE.length, fileStore);
    const format = detectSystemOneImageFormat(header);
    if (format === undefined) throw new Error(`System One multipart part ${JSON.stringify(entry.part)} must be a PNG or JPEG image`);
    // Per TypeSafe's contract, `part` takes precedence over `data_base64`.
    normalizedAssets.push([ref, { type: 'image', format, data_base64: image.kind === 'eager' ? encodeBase64(image.bytes) : image.file.lazyBase64 }]);
  }
  for (const name of imageParts.keys()) {
    if (!claimed.has(name)) throw new Error(`System One multipart part ${JSON.stringify(name)} is not referenced by any asset`);
  }
  return parseDecisionRequest('typesafe-systemone', { ...parsed, assets: Object.fromEntries(normalizedAssets) });
};

const parseOpenAIDecisionsRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  rejectUnknownTopLevel(value, OPENAI_FIELDS, 'OpenAI Decisions');
  if (value.input === undefined) throw new Error('input is required');
  let state: DecisionState;
  if (typeof value.input === 'string') {
    state = { kind: 'text', value: value.input };
  } else {
    if (!Array.isArray(value.input) || value.input.length === 0) throw new Error('input must be a string or a non-empty array');
    const parts: DecisionContentPart[] = [];
    for (const [index, item] of value.input.entries()) {
      if (!isJsonObject(item)) throw new Error(`input[${index}] must be an object`);
      if (!OPENAI_ROLES.has(String(item.role))) throw new Error(`input[${index}].role is not supported`);
      const content = openAIContent(item.content, `input[${index}].content`);
      if (typeof content === 'string') parts.push({ type: 'text', text: content });
      else parts.push(...content);
    }
    state = parts.length === 1 && parts[0]?.type === 'json' ? { kind: 'json', value: parts[0].data } : { kind: 'parts', parts };
  }
  if (!Array.isArray(value.questions)) throw new Error('questions must be an array');
  const questions: DecisionQuestion[] = value.questions.map((entry, index) => {
    const qf = `questions[${index}]`;
    if (!isJsonObject(entry)) throw new Error(`${qf} must be an object`);
    const name = requiredString(entry.name, `${qf}.name`);
    const content = openAIContent(entry.instructions, `${qf}.instructions`);
    const instructions: DecisionInstructions = typeof content === 'string' ? { kind: 'text', value: content } : { kind: 'parts', parts: content };
    if (entry.type === 'predicate') return { type: 'noul', name, instructions };
    if (entry.type === 'choice') {
      if (!Array.isArray(entry.choices)) throw new Error(`${qf}.choices must be an array`);
      const options = entry.choices.map((c, ci): DecisionChoiceOption => {
        const cf = `${qf}.choices[${ci}]`;
        if (!isJsonObject(c)) throw new Error(`${cf} must be an object`);
        if (typeof c.value !== 'string' && typeof c.value !== 'boolean') throw new Error(`${cf}.value must be a string or boolean`);
        const desc = optionalString(c.description, `${cf}.description`);
        return desc === undefined ? { value: c.value } : { value: c.value, description: desc };
      });
      return { type: 'choice', name, instructions, options: bounded(options, `${qf}.choices`, CHOICE_MIN, CHOICE_MAX) };
    }
    if (entry.type === 'score') {
      if (!Array.isArray(entry.levels)) throw new Error(`${qf}.levels must be an array`);
      const levels = entry.levels.map((l, li): DecisionScoreLevel => {
        const lf = `${qf}.levels[${li}]`;
        if (!isJsonObject(l)) throw new Error(`${lf} must be an object`);
        const label = requiredString(l.label, `${lf}.label`);
        const desc = optionalString(l.description, `${lf}.description`);
        return desc === undefined ? { label } : { label, description: desc };
      });
      return { type: 'score', name, instructions, levels: bounded(levels, `${qf}.levels`, SCORE_MIN, SCORE_MAX) };
    }
    throw new Error(`${qf}.type must be one of predicate, choice, score`);
  });
  if (questions.length === 0) throw new Error('questions must contain at least one question');
  return { sourceProtocol: 'openai-decisions', raw: value, state, questions };
};

const geminiTextBlock = (block: unknown, field: string): string => {
  if (!isJsonObject(block) || block.type !== 'text' || typeof block.text !== 'string') throw new Error(`${field} must be a text content block`);
  return block.text;
};

// Gemini Decisions concatenates adjacent text blocks without a separator.
// https://aistudio.google.com/docs/decisions-api#input
const geminiInputState = (input: unknown): DecisionState => {
  if (typeof input === 'string') {
    if (input === '') throw new Error('input must not be empty');
    return { kind: 'text', value: input };
  }
  const list = Array.isArray(input) ? input : isJsonObject(input) ? [input] : undefined;
  if (list === undefined) throw new Error('input must be a string, a content block, or an array of content blocks');
  if (list.length === 0) throw new Error('input must not be empty');
  const parts: DecisionContentPart[] = [];
  for (const [index, block] of list.entries()) {
    const f = `input[${index}]`;
    if (!isJsonObject(block)) throw new Error(`${f} must be a content block`);
    if (block.type === 'text') {
      const text = geminiTextBlock(block, f);
      const prev = parts.at(-1);
      if (prev?.type === 'text') prev.text += text;
      else parts.push({ type: 'text', text });
      continue;
    }
    if (block.type !== 'image' && block.type !== 'audio' && block.type !== 'video' && block.type !== 'document') {
      throw new Error(`${f}.type ${JSON.stringify(block.type)} is not supported`);
    }
    if ((block.data !== undefined) === (block.uri !== undefined)) throw new Error(`${f} must carry exactly one of data or uri`);
    parts.push({
      type: block.type,
      source: block.uri !== undefined
        ? { uri: requiredString(block.uri, `${f}.uri`) }
        : { data: requiredString(block.data, `${f}.data`), mimeType: requiredString(block.mime_type, `${f}.mime_type`) },
    });
  }
  if (parts.length === 1 && parts[0]!.type === 'text') {
    if (parts[0]!.text === '') throw new Error('input must not be empty');
    return { kind: 'text', value: parts[0]!.text };
  }
  return { kind: 'parts', parts };
};

const parseGeminiDecisionsRequest = (value: Record<string, unknown>): CanonicalDecisionRequest => {
  rejectUnknownTopLevel(value, GEMINI_FIELDS, 'Gemini Decisions');
  if (value.input === undefined) throw new Error('input is required');
  const state = geminiInputState(value.input);
  if (!isJsonObject(value.questions)) throw new Error('questions must be an object keyed by question name');
  const questions: DecisionQuestion[] = Object.entries(value.questions).map(([name, entry]) => {
    if (!GEMINI_KEY.test(name)) throw new Error(`questions key ${JSON.stringify(name)} must be 1-64 characters of A-Z, a-z, 0-9, _ or -`);
    if (!isJsonObject(entry)) throw new Error(`questions.${name} must be an object`);
    // Instructions are text only; at least one block is required.
    // https://aistudio.google.com/api-reference/decisions#Resource:Question
    const instRaw = entry.instructions;
    const instField = `questions.${name}.instructions`;
    if (instRaw == null) throw new Error(`${instField} is required`);
    let instText: string;
    if (typeof instRaw === 'string') instText = instRaw;
    else if (!Array.isArray(instRaw)) instText = geminiTextBlock(instRaw, instField);
    else {
      if (instRaw.length === 0) throw new Error(`${instField} must contain at least one text block`);
      instText = instRaw.map((b, i) => geminiTextBlock(b, `${instField}[${i}]`)).join('');
    }
    const instructions: DecisionInstructions = { kind: 'text', value: instText };
    const cf = `questions.${name}.criteria`;
    if (entry.type === 'noul') {
      if (entry.criteria === undefined) return { type: 'noul', name, instructions };
      if (!isJsonObject(entry.criteria)) throw new Error(`${cf} must be an object`);
      const t = optionalString(entry.criteria.true_description, `${cf}.true_description`);
      const f = optionalString(entry.criteria.false_description, `${cf}.false_description`);
      return {
        type: 'noul',
        name,
        instructions,
        ...(t === undefined && f === undefined ? {} : { criteria: { ...(t === undefined ? {} : { true: t }), ...(f === undefined ? {} : { false: f }) } }),
      };
    }
    if (entry.type === 'choice') {
      if (!isJsonObject(entry.criteria)) throw new Error(`${cf} must be an object`);
      const options = Object.entries(entry.criteria).map(([key, desc]): DecisionChoiceOption => {
        if (!isGeminiOptionKey(key)) throw new Error(`${cf} key ${JSON.stringify(key)} is not a Gemini option ID`);
        if (typeof desc !== 'string') throw new Error(`${cf}.${key} must be a string`);
        // An empty description indicates that the option ID explains itself.
        // https://aistudio.google.com/docs/decisions-api#choice
        return desc === '' ? { value: key } : { value: key, description: desc };
      });
      return { type: 'choice', name, instructions, options: bounded(options, cf, CHOICE_MIN, CHOICE_MAX) };
    }
    if (entry.type === 'score') {
      if (!Array.isArray(entry.criteria)) throw new Error(`${cf} must be an array of level descriptions`);
      const levels = entry.criteria.map((label, i): DecisionScoreLevel => ({ label: requiredString(label, `${cf}[${i}]`) }));
      return { type: 'score', name, instructions, levels: bounded(levels, cf, SCORE_MIN, GEMINI_LEVEL_MAX) };
    }
    throw new Error(`questions.${name}.type must be one of noul, choice, score`);
  });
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
  }
};

const levelEntry = (level: DecisionScoreLevel): DecisionDescription =>
  level.description === undefined ? level.label : { label: level.label, description: level.description };

// Gemini Decisions passes structured JSON as serialized text so inner keys are not read as content blocks.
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

const openAIMediaIncompatibility = (part: DecisionMediaPart, index: number): string | null => {
  if (part.type !== 'image') return `${part.type} evidence cannot reach an OpenAI Decisions target`;
  return 'uri' in part.source && !/^https?:\/\//i.test(part.source.uri)
    ? `image ${index} must be a base64 data URL or an HTTP(S) URL to reach an OpenAI Decisions target`
    : null;
};

const openAIImageUrl = (part: DecisionMediaPart, index: number): TextValue => {
  const err = openAIMediaIncompatibility(part, index);
  if (err !== null) throw new Error(err);
  return 'data' in part.source ? lazy`data:${part.source.mimeType};base64,${part.source.data}` : part.source.uri;
};

const openAIContentParts = (parts: readonly DecisionContentPart[]): readonly Record<string, unknown>[] =>
  parts.map((part, i) => part.type === 'text'
    ? { type: 'input_text', text: part.text }
    : part.type === 'json'
      ? { type: 'input_json', data: part.data }
      : { type: 'input_image', image_url: openAIImageUrl(part, i) });

const stateParts = (state: DecisionState): readonly DecisionContentPart[] =>
  state.kind === 'parts' ? state.parts : state.kind === 'json' ? state.images ?? [] : [];

const choiceKeyCollision = (question: DecisionChoiceQuestion, label: string): string | null => {
  const seen = new Set<string>();
  for (const option of question.options) {
    const key = String(option.value);
    if (seen.has(key)) return `choice question ${question.name} has values that collapse to the same ${label}`;
    seen.add(key);
  }
  return null;
};

export const decisionRequestIncompatibility = (targetProtocol: DecisionProtocol, request: CanonicalDecisionRequest): string | null => {
  if (request.sourceProtocol !== undefined && targetProtocol === request.sourceProtocol) return null;
  const uncarried = request.uncarriedAssetReferences?.[0];
  if (uncarried !== undefined) {
    return `question ${uncarried.question} references the image asset ${JSON.stringify(uncarried.reference)}, which only System One can express`;
  }
  const checkMedia = (parts: readonly DecisionContentPart[], check: (part: DecisionMediaPart, index: number) => string | null): string | null => {
    for (const [i, part] of parts.entries()) {
      if (part.type === 'text' || part.type === 'json') continue;
      const err = check(part, i);
      if (err !== null) return err;
    }
    return null;
  };
  switch (targetProtocol) {
  case 'openai-decisions':
    for (const q of request.questions) {
      if (q.type === 'noul' && q.criteria !== undefined) return `question ${q.name} defines noul criteria, which OpenAI Decisions cannot express`;
      if (q.type === 'score' && q.levels.length > SCORE_MAX) return `score question ${q.name} has ${q.levels.length} levels, and OpenAI Decisions allows at most ${SCORE_MAX}`;
    }
    return checkMedia(stateParts(request.state), openAIMediaIncompatibility);
  case 'typesafe-systemone': {
    const sysErr = (part: DecisionMediaPart, i: number) => {
      const a = systemOneAsset(part, i);
      return typeof a === 'string' ? a : null;
    };
    for (const q of request.questions) {
      if (q.type === 'choice') {
        const collision = choiceKeyCollision(q, 'System One label');
        if (collision !== null) return collision;
      }
      if (q.instructions?.kind === 'parts') {
        const err = checkMedia(q.instructions.parts, sysErr);
        if (err !== null) return err;
      }
    }
    return checkMedia(stateParts(request.state), sysErr);
  }
  case 'gemini-decisions': {
    if (request.questions.length > GEMINI_QUESTION_MAX) {
      return `the request has ${request.questions.length} questions, and Gemini Decisions allows at most ${GEMINI_QUESTION_MAX}`;
    }
    if (request.state.kind === 'text' && request.state.value === '') return 'empty text input cannot reach a Gemini Decisions target';
    for (const part of stateParts(request.state)) {
      if (part.type !== 'text' && part.type !== 'json' && 'uri' in part.source && !/^https?:\/\//i.test(part.source.uri)) {
        return `${part.type} URI ${JSON.stringify(part.source.uri)} cannot reach a Gemini Decisions target`;
      }
    }
    for (const q of request.questions) {
      if (!GEMINI_KEY.test(q.name)) return `question name ${JSON.stringify(q.name)} is not a Gemini question key`;
      if (q.instructions === undefined) return `question ${q.name} has no instructions, which Gemini Decisions requires`;
      if (q.instructions.kind === 'parts') {
        const media = q.instructions.parts.find(p => p.type !== 'text' && p.type !== 'json');
        if (media !== undefined) return `question ${q.name} has ${media.type} instructions, which Gemini Decisions cannot express`;
      }
      if (q.type === 'choice') {
        const collision = choiceKeyCollision(q, 'Gemini option ID');
        if (collision !== null) return collision;
        const invalid = q.options.find(opt => !isGeminiOptionKey(String(opt.value)));
        if (invalid !== undefined) return `choice question ${q.name} has option ${JSON.stringify(String(invalid.value))}, which is not a Gemini option ID`;
      }
      if (q.type === 'score' && q.levels.some(level => geminiText(levelEntry(level)) === '')) {
        return `score question ${q.name} has an empty level, which Gemini Decisions rejects`;
      }
    }
    return null;
  }
  }
};

export const serializeDecisionRequest = (protocol: DecisionProtocol, model: string, request: CanonicalDecisionRequest): Record<string, unknown> => {
  const incompatibility = decisionRequestIncompatibility(protocol, request);
  if (incompatibility !== null) throw new Error(incompatibility);
  if (request.sourceProtocol !== undefined && protocol === request.sourceProtocol && request.raw !== undefined) {
    return { ...request.raw, model };
  }
  switch (protocol) {
  case 'typesafe-systemone': {
    const assets: Record<string, unknown> = {};
    let count = 0;
    const reference = (part: DecisionContentPart, i: number): unknown => {
      if (part.type === 'text') return part.text;
      if (part.type === 'json') return part.data;
      const asset = systemOneAsset(part, i);
      if (typeof asset === 'string') throw new Error(asset);
      const ref = `image-${count++}`;
      assets[ref] = { type: 'image', format: asset.format, data_base64: asset.dataBase64 };
      return ref;
    };
    const questions = Object.fromEntries(request.questions.map(q => {
      const inst = q.instructions === undefined
        ? {}
        : {
            instructions: q.instructions.kind === 'parts'
              ? q.instructions.parts.map((p, i) => reference(p, i))
              : q.instructions.value,
          };
      if (q.type === 'noul') return [q.name, { type: 'noul', ...inst, ...(q.criteria === undefined ? {} : { criteria: q.criteria }) }];
      if (q.type === 'choice') {
        return [q.name, { type: 'choice', ...inst, criteria: Object.fromEntries(q.options.map(o => [String(o.value), o.description ?? null])) }];
      }
      return [q.name, { type: 'score', ...inst, criteria: q.levels.map(levelEntry) }];
    }));
    const { state } = request;
    const stateValue = state.kind === 'text'
      ? state.value
      : state.kind === 'json'
        ? ((state.images?.length ?? 0) === 0 ? state.value : [...state.images!.map((img, i) => reference(img, i)), state.value])
        : (state.parts.length === 1 ? reference(state.parts[0]!, 0) : state.parts.map((p, i) => reference(p, i)));
    return { model, state: stateValue, questions, ...(Object.keys(assets).length === 0 ? {} : { assets }) };
  }
  case 'openai-decisions': {
    // https://developers.openai.com/api/docs/guides/decisions
    const instVal = (inst: DecisionInstructions): unknown =>
      inst.kind === 'text' ? inst.value : inst.kind === 'json' ? JSON.stringify(inst.value) : openAIContentParts(inst.parts);
    const { state } = request;
    const input = state.kind === 'text'
      ? state.value
      : state.kind === 'json'
        ? ((state.images?.length ?? 0) === 0
            ? state.value
            : [{ role: 'user', content: [...state.images!.map((img, i) => ({ type: 'input_image', image_url: openAIImageUrl(img, i) })), { type: 'input_json', data: state.value }] }])
        : [{ role: 'user', content: openAIContentParts(state.parts) }];
    return {
      model,
      input,
      questions: request.questions.map(q => {
        const inst = q.instructions === undefined ? {} : { instructions: instVal(q.instructions) };
        if (q.type === 'noul') return { type: 'predicate', name: q.name, ...inst };
        if (q.type === 'choice') {
          return {
            type: 'choice',
            name: q.name,
            ...inst,
            choices: q.options.map(o => ({ value: o.value, ...(o.description === undefined ? {} : { description: o.description }) })),
          };
        }
        return {
          type: 'score',
          name: q.name,
          ...inst,
          levels: q.levels.map(l => ({ label: l.label, ...(l.description === undefined ? {} : { description: l.description }) })),
        };
      }),
    };
  }
  case 'gemini-decisions': {
    const { state } = request;
    const input = state.kind === 'text'
      ? state.value
      : state.kind === 'json'
        ? ((state.images?.length ?? 0) === 0
            ? { type: 'text', text: geminiText(state.value) }
            : [...state.images!.map(geminiMediaBlock), { type: 'text', text: geminiText(state.value) }])
        : state.parts.map(geminiContentBlock);
    return {
      model,
      input,
      questions: Object.fromEntries(request.questions.map(q => {
        if (q.instructions === undefined) throw new Error(`question ${q.name} has no instructions, which Gemini Decisions requires`);
        const instructions = q.instructions.kind === 'text'
          ? q.instructions.value
          : q.instructions.kind === 'json'
            ? geminiText(q.instructions.value)
            : q.instructions.parts.map(geminiContentBlock);
        if (q.type === 'noul') {
          const criteria = q.criteria === undefined
            ? {}
            : {
                ...(q.criteria.true === undefined ? {} : { true_description: geminiText(q.criteria.true) }),
                ...(q.criteria.false === undefined ? {} : { false_description: geminiText(q.criteria.false) }),
              };
          return [q.name, { type: 'noul', instructions, ...(Object.keys(criteria).length === 0 ? {} : { criteria }) }];
        }
        if (q.type === 'choice') {
          return [q.name, {
            type: 'choice',
            instructions,
            criteria: Object.fromEntries(q.options.map(o => [String(o.value), o.description === undefined ? '' : geminiText(o.description)])),
          }];
        }
        return [q.name, { type: 'score', instructions, criteria: q.levels.map(l => geminiText(levelEntry(l))) }];
      })),
    };
  }
  }
};

// Object.fromEntries defines own properties so keys like __proto__ do not invoke the inherited setter.
const requiredNumberRecord = (value: unknown, field: string): Record<string, MaybeRaw<number>> => {
  if (!isJsonObject(value)) throw new Error(`${field} must be an object`);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, parseJsonNumber(v, `${field}.${k}`)]));
};

const legendEntry = (legend: Record<string, DecisionEntry> | undefined, level: string): DecisionEntry | undefined =>
  legend !== undefined && Object.hasOwn(legend, level) ? legend[level] : undefined;

// https://aistudio.google.com/api-reference/decisions#Resource:Answer
const mapKeyedAnswer = (name: string, value: unknown, gemini: boolean): DecisionAnswer => {
  if (!isJsonObject(value)) throw new Error(`answers.${name} must be an object`);
  if (value.type === 'noul') {
    if (gemini) parseJsonNumber(value.confidence, `answers.${name}.confidence`);
    return { type: 'noul', name, noul: parseJsonNumber(value.noul, `answers.${name}.noul`) };
  }
  const confidence = parseJsonNumber(value.confidence, `answers.${name}.confidence`);
  if (value.type === 'choice') {
    const choice = requiredString(value.choice, `answers.${name}.choice`);
    const record = requiredNumberRecord(value.probabilities, `answers.${name}.probabilities`);
    return { type: 'choice', name, choice, confidence, probabilities: Object.entries(record).map(([v, probability]) => ({ value: v, probability })) };
  }
  if (value.type === 'score') {
    const score = parseJsonNumber(value.score, `answers.${name}.score`);
    const legend = isJsonObject(value.legend) ? value.legend as Record<string, DecisionEntry> : undefined;
    if (gemini && legend === undefined) throw new Error(`answers.${name}.legend must be an object`);
    const record = requiredNumberRecord(value.probabilities, `answers.${name}.probabilities`);
    return {
      type: 'score',
      name,
      score,
      confidence,
      probabilities: Object.entries(record).map(([lvl, probability]) => {
        const label = legendEntry(legend, lvl);
        return { value: Number(lvl), ...(typeof label === 'string' ? { label } : {}), probability };
      }),
      ...(legend === undefined ? {} : { legend }),
    };
  }
  throw new Error(`answers.${name}.type must be one of noul, choice, score`);
};

export const parseDecisionResponse = (protocol: DecisionProtocol, body: Record<string, unknown>): CanonicalDecisionResponse => {
  // https://developers.openai.com/api/reference/resources/decisions/methods/create
  // https://aistudio.google.com/api-reference/decisions#Resource:CreateDecisionResponse
  const rawUsage = isJsonObject(body.usage) ? body.usage : undefined;
  let usage: DecisionUsage = {};
  if (rawUsage !== undefined) {
    if (protocol === 'gemini-decisions') {
      const inputTokens = readFiniteJsonNumber(rawUsage.total_input_tokens);
      const cachedTokens = readFiniteJsonNumber(rawUsage.total_cached_tokens);
      const outputTokens = readFiniteJsonNumber(rawUsage.total_output_tokens);
      usage = {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(cachedTokens === undefined ? {} : { cachedTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
      };
    } else {
      const inputTokens = readFiniteJsonNumber(rawUsage.input_tokens);
      const outputTokens = readFiniteJsonNumber(rawUsage.output_tokens);
      const details = isJsonObject(rawUsage.input_tokens_details) ? rawUsage.input_tokens_details : undefined;
      const cachedTokens = readFiniteJsonNumber(details?.cached_tokens);
      const cacheWriteTokens = readFiniteJsonNumber(details?.cache_write_tokens);
      usage = {
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(cachedTokens === undefined ? {} : { cachedTokens }),
        ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
      };
    }
  }

  if (protocol === 'gemini-decisions') {
    const feedback = isJsonObject(body.prompt_feedback) ? body.prompt_feedback : undefined;
    const blockReason = optionalString(feedback?.block_reason, 'prompt_feedback.block_reason');
    if (blockReason !== undefined) {
      if (body.answers !== undefined && (!isJsonObject(body.answers) || Object.keys(body.answers).length > 0)) {
        throw new Error('answers must be empty when prompt_feedback.block_reason is set');
      }
      const message = optionalString(feedback?.block_reason_message, 'prompt_feedback.block_reason_message');
      return { raw: body, answers: [], blocked: { reason: blockReason, ...(message === undefined ? {} : { message }) }, usage };
    }
    if (!isJsonObject(body.answers)) throw new Error('answers must be an object keyed by question name');
    return { raw: body, answers: Object.entries(body.answers).map(([name, entry]) => mapKeyedAnswer(name, entry, true)), usage };
  }

  if (protocol === 'typesafe-systemone') {
    if (!isJsonObject(body.answers)) throw new Error('answers must be an object keyed by question name');
    return {
      raw: body,
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      answers: Object.entries(body.answers).map(([name, entry]) => mapKeyedAnswer(name, entry, false)),
      usage,
    };
  }

  if (!Array.isArray(body.answers)) throw new Error('answers must be an array');
  const answers: DecisionAnswer[] = body.answers.map((entry, index) => {
    if (!isJsonObject(entry)) throw new Error(`answers[${index}] must be an object`);
    const name = requiredString(entry.name, 'answers[].name');
    if (entry.type === 'refusal') return { type: 'refusal', name };
    if (entry.type === 'predicate') return { type: 'noul', name, noul: parseJsonNumber(entry.probability, `answers.${name}.probability`) };
    const confidence = parseJsonNumber(entry.confidence, `answers.${name}.confidence`);
    const probField = `answers.${name}.probabilities`;
    if (entry.type === 'choice') {
      if (typeof entry.choice !== 'string' && typeof entry.choice !== 'boolean') throw new Error(`answers.${name}.choice must be a string or boolean`);
      if (!Array.isArray(entry.probabilities)) throw new Error(`${probField} must be an array`);
      return {
        type: 'choice',
        name,
        choice: entry.choice,
        confidence,
        probabilities: entry.probabilities.map((p, pi) => {
          if (!isJsonObject(p)) throw new Error(`${probField}[${pi}] must be an object`);
          if (typeof p.value !== 'string' && typeof p.value !== 'boolean') throw new Error(`${probField}[${pi}].value must be a string or boolean`);
          return { value: p.value, probability: parseJsonNumber(p.probability, `${probField}[${pi}].probability`) };
        }),
      };
    }
    if (entry.type === 'score') {
      if (!Array.isArray(entry.probabilities)) throw new Error(`${probField} must be an array`);
      // Derive a legend from OpenAI's inline level labels so System One and Gemini targets receive level names.
      const legend: Record<string, string> = {};
      const probabilities = entry.probabilities.map((p, pi) => {
        if (!isJsonObject(p)) throw new Error(`${probField}[${pi}] must be an object`);
        const val = readFiniteJsonNumber(p.value);
        if (val === undefined) throw new Error(`${probField}[${pi}].value must be a number`);
        const label = optionalString(p.label, `${probField}[${pi}].label`);
        if (label !== undefined) legend[String(val)] = label;
        return { value: val, ...(label === undefined ? {} : { label }), probability: parseJsonNumber(p.probability, `${probField}[${pi}].probability`) };
      });
      return {
        type: 'score',
        name,
        score: parseJsonNumber(entry.score, `answers.${name}.score`),
        confidence,
        probabilities,
        ...(Object.keys(legend).length === 0 ? {} : { legend }),
      };
    }
    throw new Error(`answers[${index}].type ${JSON.stringify(entry.type)} is not supported`);
  });
  return { raw: body, ...(typeof body.model === 'string' ? { model: body.model } : {}), answers, usage };
};

// Exact decimal complement avoids IEEE-754 drift such as 1 - 0.07 = 0.9299999999999999.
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

const renderUsage = ({ usage }: CanonicalDecisionResponse, protocol: DecisionProtocol): Record<string, unknown> | undefined => {
  if (protocol === 'gemini-decisions') {
    if (usage.inputTokens === undefined && usage.cachedTokens === undefined && usage.outputTokens === undefined) return undefined;
    return {
      ...(usage.inputTokens === undefined ? {} : { total_input_tokens: usage.inputTokens }),
      ...(usage.cachedTokens === undefined ? {} : { total_cached_tokens: usage.cachedTokens }),
      ...(usage.outputTokens === undefined ? {} : { total_output_tokens: usage.outputTokens }),
    };
  }
  const details = protocol === 'openai-decisions' && (usage.cachedTokens !== undefined || usage.cacheWriteTokens !== undefined)
    ? {
        ...(usage.cachedTokens === undefined ? {} : { cached_tokens: usage.cachedTokens }),
        ...(usage.cacheWriteTokens === undefined ? {} : { cache_write_tokens: usage.cacheWriteTokens }),
      }
    : undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined && details === undefined) return undefined;
  return {
    ...(usage.inputTokens === undefined ? {} : { input_tokens: usage.inputTokens }),
    ...(details === undefined ? {} : { input_tokens_details: details }),
    ...(usage.outputTokens === undefined ? {} : { output_tokens: usage.outputTokens }),
  };
};

export const renderDecisionResponse = (protocol: DecisionProtocol, response: CanonicalDecisionResponse): Record<string, unknown> => {
  const usage = renderUsage(response, protocol);
  const usageField = usage === undefined ? {} : { usage };
  if (protocol === 'gemini-decisions' && response.blocked !== undefined) {
    return {
      answers: {},
      prompt_feedback: {
        block_reason: response.blocked.reason,
        ...(response.blocked.message === undefined ? {} : { block_reason_message: response.blocked.message }),
      },
      ...usageField,
    };
  }
  if (response.blocked !== undefined) {
    const dialect = protocol === 'typesafe-systemone' ? 'System One' : 'OpenAI Decisions';
    throw new Error(`the upstream blocked the prompt under its input policy (${response.blocked.reason}${response.blocked.message === undefined ? '' : `: ${response.blocked.message}`}), which ${dialect} cannot express`);
  }
  if (protocol === 'openai-decisions') {
    return {
      ...(response.model === undefined ? {} : { model: response.model }),
      answers: response.answers.map(a => {
        if (a.type === 'refusal') return { type: 'refusal', name: a.name };
        if (a.type === 'noul') return { type: 'predicate', name: a.name, probability: a.noul };
        if (a.type === 'choice') {
          return { type: 'choice', name: a.name, choice: a.choice, confidence: a.confidence, probabilities: a.probabilities.map(e => ({ value: e.value, probability: e.probability })) };
        }
        return {
          type: 'score',
          name: a.name,
          score: a.score,
          confidence: a.confidence,
          probabilities: a.probabilities.map(e => ({ value: e.value, ...(e.label === undefined ? {} : { label: e.label }), probability: e.probability })),
        };
      }),
      ...usageField,
    };
  }
  const gemini = protocol === 'gemini-decisions';
  const dialect = gemini ? 'Gemini Decisions' : 'System One';
  const answers = Object.fromEntries(response.answers.map(a => {
    if (a.type === 'refusal') throw new Error(`answers.${a.name} is a refusal, which ${dialect} cannot express`);
    if (a.type === 'noul') {
      if (!gemini) return [a.name, { type: 'noul', noul: a.noul }];
      // https://aistudio.google.com/docs/decisions-api#confidence
      const noul = typeof a.noul === 'number' ? a.noul : Number(a.noul.rawJSON);
      return [a.name, { type: 'noul', noul: a.noul, confidence: Math.max(noul, decimalComplement(noul)) }];
    }
    if (a.type === 'choice') {
      return [a.name, {
        type: 'choice',
        choice: String(a.choice),
        confidence: a.confidence,
        probabilities: Object.fromEntries(a.probabilities.map(e => [String(e.value), e.probability])),
      }];
    }
    if (!gemini) {
      return [a.name, {
        type: 'score',
        score: a.score,
        confidence: a.confidence,
        probabilities: Object.fromEntries(a.probabilities.map(e => [String(e.value), e.probability])),
        ...(a.legend === undefined ? {} : { legend: a.legend }),
      }];
    }
    const levels = a.probabilities.map(e => {
      const level = String(e.value);
      const label = legendEntry(a.legend, level) ?? e.label;
      return { level, probability: e.probability, ...(label === undefined ? {} : { label: geminiText(label) }) };
    });
    return [a.name, {
      type: 'score',
      score: a.score,
      confidence: a.confidence,
      probabilities: Object.fromEntries(levels.map(({ level, probability }) => [level, probability])),
      legend: Object.fromEntries(levels.flatMap(({ level, label }) => label === undefined ? [] : [[level, label]])),
    }];
  }));
  return { ...(gemini || response.model === undefined ? {} : { model: response.model }), answers, ...usageField };
};
