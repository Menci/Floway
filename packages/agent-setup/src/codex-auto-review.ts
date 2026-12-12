import { z } from 'zod';

// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/model-provider/src/provider.rs#L99
export const DEFAULT_CODEX_AUTO_REVIEW_FALLBACKS = ['codex-auto-review'] as const;

export const codexAutoReviewFallbacksSchema = z.array(z.string().refine(pattern => {
  if (!pattern.trim()) return false;
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}, 'Enter a non-empty regular expression.'));

export const selectCodexAutoReviewer = (slugs: readonly string[], patterns: readonly string[]): string | null => {
  for (const pattern of patterns) {
    const fullMatch = new RegExp(`^(?:${pattern})$`);
    const slug = slugs.find(candidate => fullMatch.test(candidate));
    if (slug !== undefined) return slug;
  }
  return null;
};
