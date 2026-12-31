import {
  isJsonNumber,
  isJsonObject,
  parseJsonNumber,
  readFiniteJsonNumber,
  readSafeJsonInteger,
  type MaybeRaw,
} from '@floway-dev/json-shared';
import type { RerankProtocol, RerankSourceProtocol } from '@floway-dev/protocols/rerank';

type RerankInput = string | Record<string, unknown>;

export interface CanonicalRerankRequest {
  sourceProtocol: RerankSourceProtocol;
  raw: Record<string, unknown>;
  query: RerankInput;
  documents: RerankInput[];
  topN?: number;
  returnDocuments?: boolean;
  rankFields?: string[];
  maxChunksPerDocument?: number;
  maxTokensPerDocument?: number;
  priority?: number;
  truncation?: boolean;
  maxDocumentLength?: number;
  returnEmbeddings?: boolean;
}

interface CanonicalRerankResult {
  index: number;
  relevanceScore: MaybeRaw<number>;
  document?: RerankInput;
  embedding?: MaybeRaw<number>[];
}

export interface CanonicalRerankResponse {
  raw: Record<string, unknown>;
  id?: string;
  model?: string;
  results: CanonicalRerankResult[];
  totalTokens?: number;
  searchUnits?: number;
}

export interface ParsedRerankRequest {
  model: string;
  request: CanonicalRerankRequest;
}

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
};

const optionalBoolean = (value: unknown, field: string, nullable = false): boolean | undefined => {
  if (value === undefined || (nullable && value === null)) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`${field} must be a boolean`);
  }
  return value;
};

const optionalPositiveInteger = (value: unknown, field: string, nullable = false): number | undefined => {
  if (value === undefined || (nullable && value === null)) return undefined;
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined || parsed < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return parsed;
};

const stringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string')) {
    throw new Error(`${field} must be a non-empty array of strings`);
  }
  return value as string[];
};

const jinaInput = (value: unknown, field: string, keys: readonly ('text' | 'image')[]): RerankInput => {
  if (typeof value === 'string') return value;
  if (!isJsonObject(value) || !keys.some(key => typeof value[key] === 'string')) {
    throw new Error(`${field} must be a string or an object with a string ${keys.join(' or ')} field`);
  }
  return value;
};

const mapDocuments = <T>(value: unknown, map: (item: unknown, index: number) => T): T[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('documents must be a non-empty array');
  }
  return value.map(map);
};

const rejectFields = (body: Record<string, unknown>, protocol: RerankSourceProtocol, fields: readonly string[]): void => {
  const unsupported = fields.filter(field => body[field] !== undefined);
  if (unsupported.length > 0) {
    throw new Error(`${protocol} does not support ${unsupported.join(', ')}`);
  }
};

export const parseRerankRequest = (protocol: RerankSourceProtocol, value: unknown): ParsedRerankRequest => {
  if (!isJsonObject(value)) throw new Error('Rerank request body must be an object');
  const model = requiredString(value.model, 'model');
  const base = { sourceProtocol: protocol, raw: value };
  switch (protocol) {
  case 'cohere-v1': {
    rejectFields(value, protocol, ['max_tokens_per_doc', 'priority', 'top_k']);
    const rankFields = value.rank_fields === undefined ? undefined : stringArray(value.rank_fields, 'rank_fields');
    const topN = optionalPositiveInteger(value.top_n, 'top_n');
    const returnDocuments = optionalBoolean(value.return_documents, 'return_documents');
    const maxChunksPerDocument = optionalPositiveInteger(value.max_chunks_per_doc, 'max_chunks_per_doc');
    return {
      model,
      request: {
        ...base,
        query: requiredString(value.query, 'query'),
        documents: mapDocuments(value.documents, (doc, i) => {
          if (typeof doc === 'string') return doc;
          if (!isJsonObject(doc) || Object.values(doc).some(item => typeof item !== 'string')) {
            throw new Error(`documents[${i}] must be a string or an object whose values are strings`);
          }
          return doc;
        }),
        ...(topN === undefined ? {} : { topN }),
        ...(rankFields === undefined ? {} : { rankFields }),
        ...(returnDocuments === undefined ? {} : { returnDocuments }),
        ...(maxChunksPerDocument === undefined ? {} : { maxChunksPerDocument }),
      },
    };
  }
  case 'cohere-v2': {
    rejectFields(value, protocol, ['rank_fields', 'return_documents', 'max_chunks_per_doc', 'top_k']);
    const topN = optionalPositiveInteger(value.top_n, 'top_n');
    const maxTokensPerDocument = optionalPositiveInteger(value.max_tokens_per_doc, 'max_tokens_per_doc');
    let priority: number | undefined;
    if (value.priority !== undefined) {
      priority = readSafeJsonInteger(value.priority);
      if (priority === undefined) throw new Error('priority must be an integer');
    }
    return {
      model,
      request: {
        ...base,
        query: requiredString(value.query, 'query'),
        documents: stringArray(value.documents, 'documents'),
        ...(topN === undefined ? {} : { topN }),
        ...(maxTokensPerDocument === undefined ? {} : { maxTokensPerDocument }),
        ...(priority === undefined ? {} : { priority }),
      },
    };
  }
  case 'jina-v1': {
    rejectFields(value, protocol, ['top_k', 'rank_fields', 'max_chunks_per_doc', 'max_tokens_per_doc', 'priority']);
    // Jina returns documents unless explicitly disabled. Its live OpenAPI is
    // the authority for the model-discriminated text and multimodal inputs:
    // https://api.jina.ai/openapi.json
    const returnDocuments = optionalBoolean(value.return_documents, 'return_documents', true) ?? true;
    const topN = optionalPositiveInteger(value.top_n, 'top_n', true);
    const truncation = optionalBoolean(value.truncation, 'truncation', true);
    const maxDocumentLength = optionalPositiveInteger(value.max_doc_length, 'max_doc_length');
    const returnEmbeddings = optionalBoolean(value.return_embeddings, 'return_embeddings', true);
    return {
      model,
      request: {
        ...base,
        query: jinaInput(value.query, 'query', ['image']),
        documents: mapDocuments(value.documents, (doc, i) => jinaInput(doc, `documents[${i}]`, ['text', 'image'])),
        ...(topN === undefined ? {} : { topN }),
        returnDocuments,
        ...(truncation === undefined ? {} : { truncation }),
        ...(maxDocumentLength === undefined ? {} : { maxDocumentLength }),
        ...(returnEmbeddings === undefined ? {} : { returnEmbeddings }),
      },
    };
  }
  case 'voyage-v1': {
    rejectFields(value, protocol, ['top_n', 'rank_fields', 'max_chunks_per_doc', 'max_tokens_per_doc', 'priority', 'max_doc_length', 'return_embeddings']);
    // Voyage REST defaults return_documents=false and truncation=true:
    // https://docs.voyageai.com/reference/reranker-api.md
    const returnDocuments = optionalBoolean(value.return_documents, 'return_documents') ?? false;
    const truncation = optionalBoolean(value.truncation, 'truncation') ?? true;
    const topN = optionalPositiveInteger(value.top_k, 'top_k', true);
    return {
      model,
      request: {
        ...base,
        query: requiredString(value.query, 'query'),
        documents: stringArray(value.documents, 'documents'),
        ...(topN === undefined ? {} : { topN }),
        returnDocuments,
        truncation,
      },
    };
  }
  }
};

const stringInput = (input: RerankInput): string => {
  if (typeof input === 'string') return input;
  return typeof input.text === 'string' ? input.text : JSON.stringify(input);
};

export const rerankRequestIncompatibility = (protocol: RerankProtocol, request: CanonicalRerankRequest): string | null => {
  const hasJinaImage = request.sourceProtocol === 'jina-v1'
    && [request.query, ...request.documents].some(input => typeof input !== 'string' && typeof input.image === 'string');
  if (hasJinaImage && protocol !== 'jina-v1' && protocol !== 'dashscope-native') {
    return 'image query/documents require a Jina or DashScope native target';
  }
  if (protocol !== 'cohere-v1' && (request.rankFields !== undefined || request.maxChunksPerDocument !== undefined)) {
    return 'rank_fields and max_chunks_per_doc require a Cohere v1 target';
  }
  if (protocol !== 'cohere-v2' && (request.maxTokensPerDocument !== undefined || request.priority !== undefined)) {
    return 'max_tokens_per_doc and priority require a Cohere v2 target';
  }
  if (protocol !== 'jina-v1' && request.maxDocumentLength !== undefined) {
    return 'max_doc_length requires a Jina target';
  }
  if (protocol !== 'jina-v1' && request.returnEmbeddings === true) {
    return 'return_embeddings=true requires a Jina target';
  }
  if (protocol !== 'jina-v1' && protocol !== 'voyage-v1' && request.truncation === false) {
    return 'truncation=false requires a Jina or Voyage target';
  }
  return null;
};

export const serializeRerankRequest = (protocol: RerankProtocol, model: string, request: CanonicalRerankRequest): Record<string, unknown> => {
  const incompatibility = rerankRequestIncompatibility(protocol, request);
  if (incompatibility !== null) throw new Error(incompatibility);
  if (protocol === request.sourceProtocol) return { ...request.raw, model };
  const strings = request.documents.map(stringInput);
  const topN = request.topN === undefined ? {} : { top_n: request.topN };
  const returnDocs = request.returnDocuments === undefined ? {} : { return_documents: request.returnDocuments };
  switch (protocol) {
  case 'cohere-v1':
    return {
      model,
      query: stringInput(request.query),
      documents: request.documents.every(doc => typeof doc === 'string' || Object.values(doc).every(v => typeof v === 'string')) ? request.documents : strings,
      ...topN,
      ...(request.rankFields === undefined ? {} : { rank_fields: request.rankFields }),
      ...returnDocs,
      ...(request.maxChunksPerDocument === undefined ? {} : { max_chunks_per_doc: request.maxChunksPerDocument }),
    };
  case 'cohere-v2':
    return {
      model,
      query: stringInput(request.query),
      documents: strings,
      ...topN,
      ...(request.maxTokensPerDocument === undefined ? {} : { max_tokens_per_doc: request.maxTokensPerDocument }),
      ...(request.priority === undefined ? {} : { priority: request.priority }),
    };
  case 'jina-v1':
    return {
      model,
      query: request.query,
      documents: request.documents,
      ...topN,
      ...returnDocs,
      ...(request.truncation === undefined ? {} : { truncation: request.truncation }),
      ...(request.maxDocumentLength === undefined ? {} : { max_doc_length: request.maxDocumentLength }),
      ...(request.returnEmbeddings === undefined ? {} : { return_embeddings: request.returnEmbeddings }),
    };
  case 'voyage-v1':
    return {
      model,
      query: stringInput(request.query),
      documents: strings,
      ...(request.topN === undefined ? {} : { top_k: request.topN }),
      ...returnDocs,
      ...(request.truncation === undefined ? {} : { truncation: request.truncation }),
    };
  case 'dashscope-compatible':
    return { model, query: stringInput(request.query), documents: strings, ...topN };
  case 'dashscope-native': {
    const parameters = { ...topN, ...returnDocs };
    return {
      model,
      input: { query: request.query, documents: request.documents },
      ...(Object.keys(parameters).length === 0 ? {} : { parameters }),
    };
  }
  }
};

const resultsArray = (value: unknown, field: string): CanonicalRerankResult[] => {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((item, i) => {
    const f = `${field}[${i}]`;
    if (!isJsonObject(item)) throw new Error(`${f} must be an object`);
    const index = readSafeJsonInteger(item.index);
    if (index === undefined || index < 0) {
      throw new Error(`${f}.index must be a non-negative integer`);
    }
    const relevanceScore = parseJsonNumber(item.relevance_score, `${f}.relevance_score`);
    if (item.embedding != null && (!Array.isArray(item.embedding) || item.embedding.some(v => !isJsonNumber(v) || readFiniteJsonNumber(v) === undefined))) {
      throw new Error(`${f}.embedding must be an array of finite numbers`);
    }
    if (item.document != null && typeof item.document !== 'string' && !isJsonObject(item.document)) {
      throw new Error(`${f}.document must be a string or an object`);
    }
    return {
      index,
      relevanceScore,
      ...(item.document == null ? {} : { document: item.document }),
      ...(item.embedding == null ? {} : { embedding: item.embedding as MaybeRaw<number>[] }),
    };
  });
};

const optionalFiniteNumber = (value: unknown, field: string): number | undefined => {
  if (value == null) return undefined;
  const parsed = readFiniteJsonNumber(value);
  if (parsed === undefined) throw new Error(`${field} must be a finite number`);
  return parsed;
};

const optionalRecord = (value: unknown, field: string): Record<string, unknown> | undefined => {
  if (value == null) return undefined;
  if (!isJsonObject(value)) throw new Error(`${field} must be an object or null`);
  return value;
};

export const parseRerankResponse = (protocol: RerankProtocol, value: unknown): CanonicalRerankResponse => {
  if (!isJsonObject(value)) throw new Error('Rerank response body must be an object');
  if (protocol === 'cohere-v1' || protocol === 'cohere-v2') {
    const meta = optionalRecord(value.meta, 'meta');
    const billed = optionalRecord(meta?.billed_units, 'meta.billed_units');
    const tokens = optionalRecord(meta?.tokens, 'meta.tokens');
    const searchUnits = optionalFiniteNumber(billed?.search_units, 'meta.billed_units.search_units');
    const totalTokens = optionalFiniteNumber(tokens?.input_tokens, 'meta.tokens.input_tokens');
    if (searchUnits !== undefined && searchUnits < 0) {
      throw new Error('meta.billed_units.search_units must not be negative');
    }
    if (totalTokens !== undefined && totalTokens < 0) {
      throw new Error('meta.tokens.input_tokens must not be negative');
    }
    return {
      raw: value,
      ...(typeof value.id === 'string' ? { id: value.id } : {}),
      results: resultsArray(value.results, 'results'),
      ...(totalTokens === undefined ? {} : { totalTokens }),
      ...(searchUnits === undefined ? {} : { searchUnits }),
    };
  }
  let totalTokens: number | undefined;
  if (value.usage !== undefined) {
    const total = isJsonObject(value.usage) ? readFiniteJsonNumber(value.usage.total_tokens) : undefined;
    if (total === undefined) throw new Error('usage.total_tokens must be a finite number');
    if (total < 0) throw new Error('usage.total_tokens must not be negative');
    totalTokens = total;
  }
  const usage = totalTokens === undefined ? {} : { totalTokens };
  if (protocol === 'dashscope-native') {
    if (!isJsonObject(value.output)) throw new Error('output must be an object');
    return {
      raw: value,
      id: requiredString(value.request_id, 'request_id'),
      results: resultsArray(value.output.results, 'output.results'),
      ...usage,
    };
  }
  if (value.object !== 'list') throw new Error('object must be "list"');
  const model = requiredString(value.model, 'model');
  return {
    raw: value,
    ...(protocol === 'dashscope-compatible' ? { id: requiredString(value.id, 'id') } : {}),
    model,
    results: protocol === 'voyage-v1' ? resultsArray(value.data, 'data') : resultsArray(value.results, 'results'),
    ...usage,
  };
};

const sourceDocument = (request: CanonicalRerankRequest, result: CanonicalRerankResult): RerankInput => {
  const source = request.documents[result.index];
  if (source === undefined) {
    throw new Error(`Rerank response result index ${result.index} is outside the request documents array`);
  }
  return source;
};

export const renderRerankResponse = (
  sourceProtocol: RerankSourceProtocol,
  targetProtocol: RerankProtocol,
  response: CanonicalRerankResponse,
  request: CanonicalRerankRequest,
): Record<string, unknown> => {
  if (sourceProtocol === targetProtocol) return response.raw;
  if (sourceProtocol === 'cohere-v1' || sourceProtocol === 'cohere-v2') {
    return {
      ...(response.id === undefined ? {} : { id: response.id }),
      results: response.results.map(result => {
        const doc = sourceProtocol === 'cohere-v1' && request.returnDocuments === true ? sourceDocument(request, result) : undefined;
        return {
          index: result.index,
          relevance_score: result.relevanceScore,
          ...(doc === undefined ? {} : { document: typeof doc === 'string' ? { text: doc } : doc }),
        };
      }),
      ...(response.searchUnits === undefined && response.totalTokens === undefined
        ? {}
        : {
            meta: {
              ...(response.searchUnits === undefined ? {} : { billed_units: { search_units: response.searchUnits } }),
              ...(response.totalTokens === undefined ? {} : { tokens: { input_tokens: response.totalTokens } }),
            },
          }),
    };
  }
  const base = {
    object: 'list',
    model: response.model ?? request.raw.model,
    ...(response.totalTokens === undefined ? {} : { usage: { total_tokens: response.totalTokens } }),
  };
  return sourceProtocol === 'jina-v1'
    ? {
        ...base,
        results: response.results.map(result => ({
          index: result.index,
          relevance_score: result.relevanceScore,
          ...(request.returnDocuments === true ? { document: sourceDocument(request, result) } : {}),
          ...(result.embedding === undefined ? {} : { embedding: result.embedding }),
        })),
      }
    : {
        ...base,
        data: response.results.map(result => ({
          index: result.index,
          relevance_score: result.relevanceScore,
          ...(request.returnDocuments === true ? { document: stringInput(sourceDocument(request, result)) } : {}),
        })),
      };
};
