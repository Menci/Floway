// A field react-hook-form has registered owns its key from then on: mounting it
// writes the key into the edited values even when nothing filled it in, and
// dirtiness is decided by comparing those values against the ones the form
// opened with -- key by key, so a key one side lacks entirely reads as an edit.
// An optional field therefore opens with its key already present -- at the
// stored value when there is one, and undefined otherwise -- and every
// optional field the editor registers needs that seed.
export const withRegisteredKey = <T extends object, K extends keyof T>(key: K, value: T): T =>
  ({ [key]: undefined, ...value }) as T;

// The API key input registers `config.apiKey` for every kind that renders it,
// so the form opens with that key present. Seeding an empty string for a config
// that stores none is what makes a key typed and then deleted read as the state
// the form opened in; the stored string itself is what the input displays.
export const withApiKeyField = <T extends object>(config: T): T & { apiKey: string } =>
  ({ ...structuredClone(config), apiKey: (config as { apiKey?: string | null }).apiKey ?? '' });

export const trimApiKeyConfig = <T extends { apiKey?: string | null }>(config: T): T => {
  const cloned = structuredClone(config);
  // An emptied key must reach the provider as a cleared credential; omitting
  // it would let the config merge restore the stored key.
  if (typeof cloned.apiKey === 'string') cloned.apiKey = cloned.apiKey.trim();
  return cloned;
};
