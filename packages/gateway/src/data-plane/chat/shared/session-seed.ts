const MAX_SEED_STRING_LENGTH = 4096;
const SEED_SLICE_LENGTH = 2048;
const MAX_SERIALIZED_SEED_LENGTH = 8192;

const capSeedString = (value: string, maxLength: number, sliceLength: number): string =>
  value.length > maxLength
    ? `${value.slice(0, sliceLength)}\u2026${value.slice(-sliceLength)}:${value.length}`
    : value;

// Cap individual string values (e.g. inline base64 images/documents) during
// serialization and bound the final serialized string so large or many-block
// attachments never allocate multi-megabyte seeds while staying deterministic.
const serializeBoundedSeedContent = (content: unknown): string => {
  const serialized = JSON.stringify(content, (_key, value: unknown) => (
    typeof value === 'string' ? capSeedString(value, MAX_SEED_STRING_LENGTH, SEED_SLICE_LENGTH) : value
  ));
  return capSeedString(serialized, MAX_SERIALIZED_SEED_LENGTH, MAX_SERIALIZED_SEED_LENGTH / 2);
};

export const extractUserContentSessionSeed = <TPart>(
  content: string | readonly TPart[],
  extractText: (part: TPart) => string | undefined,
): string | undefined => {
  if (typeof content === 'string') return content.length > 0 ? content : undefined;
  const text = content
    .map(extractText)
    .filter((value): value is string => Boolean(value))
    .join('\n');
  if (text.length > 0) return text;
  return content.length > 0 ? serializeBoundedSeedContent(content) : undefined;
};
