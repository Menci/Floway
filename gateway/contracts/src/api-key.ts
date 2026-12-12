// The generation choice offered on POST /api/keys and POST /api/keys/:id/rotate.
// Not a persisted attribute — each create/rotate call carries the choice for
// that single write. 'generate' means the gateway mints a fresh token; 'custom'
// means the request carries the raw key verbatim in `custom_key`.
export type KeySource = 'generate' | 'custom';

export const KEY_SOURCES = ['generate', 'custom'] as const;

export const CUSTOM_API_KEY_MAX_LENGTH = 4096;
