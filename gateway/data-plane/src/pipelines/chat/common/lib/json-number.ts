export const readJsonNumber = (value: unknown): number | null =>
  typeof value === 'number' ? value : null;
