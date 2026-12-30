import type { SearchOperation } from '@floway-dev/gateway-web-search';
import { isJsonObject, readSafeJsonInteger, type JsonObject } from '@floway-dev/json-shared';
import { isOpenAIAlphaSearchResponseLength } from '@floway-dev/protocols/openai-alpha-search';

export type OpenAISearchOperation = Extract<SearchOperation, { kind: 'search' | 'image-search' | 'open' | 'find' }>;

export type OpenAISearchCommand =
  | OpenAISearchOperation
  | {
    readonly kind: 'invalid';
    readonly attempted: OpenAISearchOperation;
    readonly title: 'Invalid ref_id' | 'Missing argument' | 'Invalid argument';
    readonly message: string;
  }
  | { readonly kind: 'wrong-type'; readonly subProperty: string; readonly message: string };

export interface ParsedOpenAISearchCommands {
  readonly commands: readonly OpenAISearchCommand[];
  // Unsupported local features are recorded on the parse result so Alpha
  // passthrough can forward the raw command object while using the parsed
  // commands for the public action.
  readonly unsupported?: string;
}

export const isOpenAISearchOperation = (command: OpenAISearchCommand): command is OpenAISearchOperation =>
  command.kind === 'search' || command.kind === 'image-search' || command.kind === 'open' || command.kind === 'find';

// Compare HTTP resources without fragments while keeping the original wire URLs.
export const searchUrlKey = (s: string): string | undefined => {
  try {
    const url = new URL(s);
    if (url.hostname === '' || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
};

const refIdError = (refId: string): string =>
  `Error: ref_id must be a fully-qualified URL in the gateway shim (got '${refId}'). The gateway shim does not preserve prior-call ids across turns.`;

const missingArgError = (field: string): string =>
  `Error: missing required argument "${field}".`;

const wrongTypeError = (subProperty: string, actualType: string): string =>
  `Error: the \`${subProperty}\` sub-property must be an array of objects; got ${actualType}.`;

// Declaration order also fixes the output order for mixed Alpha commands.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const COMMAND_FIELDS = new Map([
  ['search_query', new Set(['q', 'recency', 'domains'])],
  ['image_query', new Set(['q', 'recency', 'domains'])],
  ['open', new Set(['ref_id'])],
  ['find', new Set(['ref_id', 'pattern'])],
]);

const unsupportedFeature = (path: string): string =>
  `The configured web search backend does not implement OpenAI search feature \`${path}\`.`;

const stringField = (record: JsonObject | undefined, key: string): string => {
  const value = record?.[key];
  return typeof value === 'string' ? value : '';
};

// Diagnostics occupy their original positions but never reach a backend.
// Clients may serialize absent optional commands and fields as null.
export const parseOpenAISearchCommands = (args: Record<string, unknown>): ParsedOpenAISearchCommands => {
  const commands: OpenAISearchCommand[] = [];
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
      commands.push({ kind: 'wrong-type', subProperty: key, message: wrongTypeError(key, typeof entries) });
      continue;
    }
    for (const [index, entry] of entries.entries()) {
      const record = isJsonObject(entry) ? entry : undefined;
      if (record !== undefined) {
        for (const [field, value] of Object.entries(record)) {
          if (value !== null && !fields.has(field)) {
            unsupported ??= unsupportedFeature(`commands.${key}[${index}].${field}`);
          }
        }
      }
      const id = commands.length;
      if (key === 'search_query') {
        const query = stringField(record, 'q');
        if (record === undefined || query === '') {
          commands.push({ kind: 'invalid', attempted: { kind: 'search', id, query }, title: 'Missing argument', message: missingArgError('q') });
          continue;
        }
        const { domains, recency } = record;
        const allowed = Array.isArray(domains) ? domains.filter((domain): domain is string => typeof domain === 'string') : [];
        const recencyDays = readSafeJsonInteger(recency);
        commands.push({
          kind: 'search',
          id,
          query,
          ...(allowed.length === 0 ? {} : { domains: allowed }),
          ...(recencyDays !== undefined && recencyDays >= 0 ? { recencyDays } : {}),
        });
        continue;
      }
      if (key === 'image_query') {
        const query = stringField(record, 'q');
        const attempted = { kind: 'image-search', id, query } as const;
        if (record === undefined || query.trim() === '') {
          commands.push({ kind: 'invalid', attempted, title: 'Missing argument', message: missingArgError('q') });
          continue;
        }
        const { domains, recency } = record;
        const recencyDays = readSafeJsonInteger(recency);
        if (domains != null && (!Array.isArray(domains) || !domains.every(domain => typeof domain === 'string'))) {
          commands.push({ kind: 'invalid', attempted, title: 'Invalid argument', message: 'Error: domains must be an array of strings.' });
          continue;
        }
        if (recency != null && (recencyDays === undefined || recencyDays < 0)) {
          commands.push({ kind: 'invalid', attempted, title: 'Invalid argument', message: 'Error: recency must be a non-negative safe integer.' });
          continue;
        }
        commands.push({
          ...attempted,
          ...(domains == null ? {} : { domains }),
          ...(recencyDays === undefined ? {} : { recencyDays }),
        });
        continue;
      }
      const url = stringField(record, 'ref_id');
      const op: OpenAISearchOperation = key === 'open' ? { kind: 'open', id, url } : { kind: 'find', id, url, pattern: stringField(record, 'pattern') };
      if (url === '') {
        commands.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('ref_id') });
      } else if (!searchUrlKey(url)) {
        commands.push({ kind: 'invalid', attempted: op, title: 'Invalid ref_id', message: refIdError(url) });
      } else if (op.kind === 'find' && op.pattern === '') {
        commands.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('pattern') });
      } else {
        commands.push(op);
      }
    }
  }

  return unsupported === undefined ? { commands } : { commands, unsupported };
};
