import type { SearchOperation } from '@floway-dev/gateway-web-search';
import { isOpenAIAlphaSearchResponseLength } from '@floway-dev/protocols/openai-alpha-search';

export type LocalOperation = Extract<SearchOperation, { kind: 'search' | 'open' | 'find' }>;

export type OpenAISearchCommand =
  | LocalOperation
  | {
    readonly kind: 'invalid';
    readonly attempted: LocalOperation;
    readonly title: 'Invalid ref_id' | 'Missing argument';
    readonly message: string;
  }
  | { readonly kind: 'wrong-type'; readonly subProperty: string; readonly actualType: string };

export interface ParsedWebSearchOperations {
  readonly ops: readonly OpenAISearchCommand[];
  readonly unsupported?: string;
}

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

// Declaration order also fixes the output order for mixed Alpha commands.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const COMMAND_FIELDS = new Map([
  ['search_query', new Set(['q', 'recency', 'domains'])],
  ['open', new Set(['ref_id'])],
  ['find', new Set(['ref_id', 'pattern'])],
]);

// Local capability diagnostics are data. Alpha passthrough forwards the original
// command object and uses the parsed operations only for the public action.
const unsupportedFeature = (path: string): string =>
  `The configured web search backend does not implement OpenAI search feature \`${path}\`.`;

const stringField = (entry: unknown, key: string): string => {
  if (entry === null || typeof entry !== 'object') return '';
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
};

const describeJsonType = (v: unknown): string => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;

// Diagnostics occupy their original positions but never reach a backend.
// Clients may serialize absent optional commands and fields as null.
export const parseWebSearchOperations = (args: Record<string, unknown>): ParsedWebSearchOperations => {
  const ops: OpenAISearchCommand[] = [];
  let unsupported: string | undefined;
  for (const [key, value] of Object.entries(args)) {
    if (value === null || COMMAND_FIELDS.has(key)) continue;
    if (key === 'response_length' && isOpenAIAlphaSearchResponseLength(value)) continue;
    unsupported = unsupportedFeature(`commands.${key}`);
    break;
  }
  for (const [key, fields] of COMMAND_FIELDS) {
    const entries = args[key];
    if (entries === undefined || entries === null) continue;
    if (!Array.isArray(entries)) {
      ops.push({ kind: 'wrong-type', subProperty: key, actualType: describeJsonType(entries) });
      continue;
    }
    for (const [index, entry] of entries.entries()) {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        for (const [field, value] of Object.entries(entry)) {
          if (value !== null && !fields.has(field)) {
            unsupported ??= unsupportedFeature(`commands.${key}[${index}].${field}`);
          }
        }
      }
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

  return unsupported === undefined ? { ops } : { ops, unsupported };
};
