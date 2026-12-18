import { z } from 'zod';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

// Relative POSIX path inside a `.flwplg` ZIP archive. Rejects path traversal,
// absolute paths, Windows separators, empty segments, and control characters so
// archive entry lookups stay strictly confined to the extracted bundle tree.
export const isValidPluginArchivePath = (value: string): boolean => {
  if (value.length === 0) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (value.includes('\\') || CONTROL_CHAR_PATTERN.test(value)) return false;
  const segments = value.split('/');
  return segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
};

export const pluginArchivePathSchema = z
  .string()
  .min(1, 'Archive path must be non-empty')
  .refine(
    isValidPluginArchivePath,
    'Archive path must be a relative POSIX path without "..", leading "/", backslashes, or control characters',
  );
