import type { SearchOperation } from '@floway-dev/gateway-web-search';
import { isOpenAIAlphaSearchResponseLength } from '@floway-dev/protocols/openai-alpha-search';

export type LocalOperation = Exclude<SearchOperation, { kind: 'image-search' }>;

export type OpenAISearchCommand =
  | LocalOperation
  | {
    readonly kind: 'invalid';
    readonly attempted: LocalOperation;
    readonly title: 'Invalid ref_id' | 'Missing argument';
    readonly message: string;
  }
  | { readonly kind: 'unsupported'; readonly subProperty: string }
  | { readonly kind: 'wrong-type'; readonly subProperty: string; readonly actualType: string };

export type ParsedWebSearchOperations =
  | { readonly kind: 'ops'; readonly ops: readonly OpenAISearchCommand[] }
  | { readonly kind: 'malformed' };

export const isLocalOperation = (command: OpenAISearchCommand): command is LocalOperation =>
  command.kind === 'search' || command.kind === 'open' || command.kind === 'find';

// Stricter than `/^https?:\/\//i`: that regex accepts `https://` (empty
// host). Reject malformed refs at parse time so dispatch always sees a
// well-formed URL.
const isUrl = (s: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname === '') return false;
  return true;
};

const refIdError = (refId: string): string =>
  `Error: ref_id must be a fully-qualified URL in the gateway shim (got '${refId}'). The gateway shim does not preserve prior-call ids across turns.`;

const missingArgError = (field: string): string =>
  `Error: missing required argument "${field}".`;

const SUPPORTED_KEYS: ReadonlySet<string> = new Set(['search_query', 'open', 'find']);

const LOCAL_SUPPORTED_COMMAND_FIELDS: Readonly<Record<'search_query' | 'open' | 'find', ReadonlySet<string>>> = {
  search_query: new Set(['q', 'recency', 'domains']),
  open: new Set(['ref_id']),
  find: new Set(['ref_id', 'pattern']),
};

export const UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME = 'UnsupportedLocalWebSearchFeatureError';

export class UnsupportedLocalWebSearchFeatureError extends Error {
  constructor(path: string) {
    super(`The configured web search backend does not implement OpenAI search feature \`${path}\`.`);
    this.name = UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME;
  }
}

const assertObjectHasOnly = (
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
): void => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, field] of Object.entries(value)) {
    // Clients serialize absent optional fields as explicit nulls.
    if (field === null) continue;
    if (!allowed.has(key)) throw new UnsupportedLocalWebSearchFeatureError(`${path}.${key}`);
  }
};

const SUPPORTED_SCALAR_COMMANDS: ReadonlySet<string> = new Set(['response_length']);

// Local execution supports text search, open and find. The complete command object remains
// valid for alpha-search passthrough; reaching a local adapter with any other
// command or nested command parameter is an explicit error so no request field
// disappears.
//
// OpenAI Codex source of truth for SearchCommands:
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
export const assertLocalWebSearchSupport = (
  commands: Record<string, unknown>,
): void => {
  for (const [key, value] of Object.entries(commands)) {
    if (value === null) continue;
    if (SUPPORTED_SCALAR_COMMANDS.has(key)) {
      if (!isOpenAIAlphaSearchResponseLength(value)) throw new UnsupportedLocalWebSearchFeatureError(`commands.${key}`);
      continue;
    }
    if (!SUPPORTED_KEYS.has(key)) throw new UnsupportedLocalWebSearchFeatureError(`commands.${key}`);
    if (!Array.isArray(value)) continue;
    const allowed = LOCAL_SUPPORTED_COMMAND_FIELDS[key as keyof typeof LOCAL_SUPPORTED_COMMAND_FIELDS];
    for (let index = 0; index < value.length; index++) {
      assertObjectHasOnly(value[index], allowed, `commands.${key}[${index}]`);
    }
  }
};

const stringField = (entry: unknown, key: string): string => {
  if (entry === null || typeof entry !== 'object') return '';
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
};

const describeJsonType = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;

// Diagnostics occupy their original positions but never reach a backend.
// The same parser supplies the public action for the more permissive Alpha
// passthrough, so do not apply the local capability gate here.
export const parseWebSearchOperations = (args: Record<string, unknown> | null): ParsedWebSearchOperations => {
  if (args === null) return { kind: 'malformed' };
  const ops: OpenAISearchCommand[] = [];
  for (const key of ['search_query', 'open', 'find'] as const) {
    const entries = args[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries)) {
      ops.push({ kind: 'wrong-type', subProperty: key, actualType: describeJsonType(entries) });
      continue;
    }
    for (const entry of entries) {
      const id = ops.length;
      if (key === 'search_query') {
        const query = stringField(entry, 'q');
        if (query === '') {
          ops.push({ kind: 'invalid', attempted: { kind: 'search', id, query }, title: 'Missing argument', message: missingArgError('q') });
          continue;
        }
        const { domains, recency } = entry as Record<string, unknown>;
        const allowed = Array.isArray(domains) ? domains.filter((domain): domain is string => typeof domain === 'string') : [];
        ops.push({
          kind: 'search',
          id,
          query,
          ...(allowed.length === 0 ? {} : { domains: allowed }),
          ...(typeof recency === 'number' && Number.isInteger(recency) && recency >= 0 ? { recencyDays: recency } : {}),
        });
        continue;
      }
      const url = stringField(entry, 'ref_id');
      const op: LocalOperation = key === 'open' ? { kind: 'open', id, url } : { kind: 'find', id, url, pattern: stringField(entry, 'pattern') };
      if (url === '') {
        ops.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('ref_id') });
      } else if (!isUrl(url)) {
        ops.push({ kind: 'invalid', attempted: op, title: 'Invalid ref_id', message: refIdError(url) });
      } else if (op.kind === 'find' && op.pattern === '') {
        ops.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('pattern') });
      } else {
        ops.push(op);
      }
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (SUPPORTED_KEYS.has(key) || SUPPORTED_SCALAR_COMMANDS.has(key)) continue;
    const count = Array.isArray(value) ? value.length : 1;
    for (let i = 0; i < count; i++) ops.push({ kind: 'unsupported', subProperty: key });
  }
  return { kind: 'ops', ops };
};
