// The generation choice offered on POST /api/keys and POST /api/keys/:id/rotate.
// Not a persisted attribute — each create/rotate call carries the choice for
// that single write. 'generate' means the gateway mints a fresh token; 'custom'
// means the request carries the raw key verbatim in `custom_key`.
export type KeySource = 'generate' | 'custom';

export const KEY_SOURCES = ['generate', 'custom'] as const;

export const CUSTOM_API_KEY_MAX_LENGTH = 4096;

export interface NamedApiKey {
  readonly id: string;
  readonly name: string;
}

// Pin locale and numeric collation so Node, Cloudflare Workers, and browsers
// produce identical API key ordering regardless of host locale.
const apiKeyNameCollator = new Intl.Collator('en', { numeric: true });

const compareStringsCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const compareApiKeyNames = (left: string, right: string): number =>
  apiKeyNameCollator.compare(left, right) || compareStringsCodeUnit(left, right);

export const compareApiKeysByName = (left: NamedApiKey, right: NamedApiKey): number =>
  compareApiKeyNames(left.name, right.name) || compareStringsCodeUnit(left.id, right.id);

export const sortApiKeysByName = <T extends NamedApiKey>(keys: readonly T[]): T[] =>
  keys.toSorted(compareApiKeysByName);

export const sortApiKeyIdsByName = (
  keyIds: readonly string[],
  nameById: ReadonlyMap<string, string>,
): string[] => keyIds.toSorted((left, right) => compareApiKeysByName(
  { id: left, name: nameById.get(left) ?? left },
  { id: right, name: nameById.get(right) ?? right },
));
