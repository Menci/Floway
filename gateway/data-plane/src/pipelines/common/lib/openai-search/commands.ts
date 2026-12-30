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
  command.kind !== 'wrong-type' && command.kind !== 'invalid';

export const isSearchUrl = (s: string): boolean => {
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

const wrongTypeError = (subProperty: string, actualType: string): string =>
  `Error: the \`${subProperty}\` sub-property must be an array of objects; got ${actualType}.`;

// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const queryProperties = {
  q: { type: 'string', description: 'The search query.' },
  recency: { type: 'integer', minimum: 0, description: 'Limit results to this many recent days.' },
  domains: { type: 'array', items: { type: 'string' }, description: 'Limit results to these domains.' },
};
const refId = { type: 'string', description: 'A fully qualified HTTP or HTTPS URL.' };

// Declaration order fixes mixed Alpha output order. The shim derives its
// function parameters from the same fields that the local parser accepts.
export const OPENAI_SEARCH_COMMANDS = {
  search_query: { kind: 'search', properties: queryProperties, required: ['q'], description: 'Run one or more web searches.' },
  image_query: { kind: 'image-search', properties: queryProperties, required: ['q'], description: 'Run one or more image searches.' },
  open: { kind: 'open', properties: { ref_id: refId }, required: ['ref_id'], description: 'Read the text of a web page.' },
  find: {
    kind: 'find',
    properties: { ref_id: refId, pattern: { type: 'string', description: 'A case-insensitive substring to find.' } },
    required: ['ref_id', 'pattern'],
    description: 'Find matches on a web page and return their surrounding text.',
  },
} as const;

const commandEntries = Object.entries(OPENAI_SEARCH_COMMANDS);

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
    if (value === null || Object.hasOwn(OPENAI_SEARCH_COMMANDS, key)) continue;
    if (key === 'response_length' && isOpenAIAlphaSearchResponseLength(value)) continue;
    unsupported = unsupportedFeature(`commands.${key}`);
    break;
  }
  for (const [key, { kind, properties }] of commandEntries) {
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
          if (value !== null && !Object.hasOwn(properties, field)) {
            unsupported ??= unsupportedFeature(`commands.${key}[${index}].${field}`);
          }
        }
      }
      const id = commands.length;
      if (kind === 'search' || kind === 'image-search') {
        const query = stringField(record, 'q');
        const attempted = { kind, id, query };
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
          // Text search treats an empty per-query array as no domain hint.
          ...(domains == null || (kind === 'search' && domains.length === 0) ? {} : { domains }),
          ...(recencyDays === undefined ? {} : { recencyDays }),
        });
        continue;
      }
      const url = stringField(record, 'ref_id').trim();
      const op: OpenAISearchOperation = kind === 'open' ? { kind, id, url } : { kind, id, url, pattern: stringField(record, 'pattern') };
      if (url === '') {
        commands.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('ref_id') });
      } else if (!isSearchUrl(url)) {
        commands.push({ kind: 'invalid', attempted: op, title: 'Invalid ref_id', message: refIdError(url) });
      } else if (op.kind === 'find' && op.pattern.trim() === '') {
        commands.push({ kind: 'invalid', attempted: op, title: 'Missing argument', message: missingArgError('pattern') });
      } else {
        commands.push(op);
      }
    }
  }

  return unsupported === undefined ? { commands } : { commands, unsupported };
};
