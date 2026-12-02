const MAX_SEED_STRING_LENGTH = 4096;
const SEED_SLICE_LENGTH = 2048;

// Cap individual string values (e.g. inline base64 images/documents) during
// serialization so large attachments never allocate multi-megabyte seed
// strings while keeping head + tail + original length deterministic.
export const serializeBoundedSeedContent = (content: unknown): string =>
  JSON.stringify(content, (_key, value: unknown) => (
    typeof value === 'string' && value.length > MAX_SEED_STRING_LENGTH
      ? `${value.slice(0, SEED_SLICE_LENGTH)}\u2026${value.slice(-SEED_SLICE_LENGTH)}:${value.length}`
      : value
  ));
