import { loadCodexCatalog } from '../../data-plane/codex/models.ts';
import { type AuthedContext, effectiveUpstreamIdsFromContext, userFromContext } from '../../middleware/auth.ts';
import type { CtxWithJson } from '../../middleware/zod-validator.ts';
import { getRepo } from '../../repo/index.ts';
import type { adminSiteSettingsBody, siteSettingsBody } from '../schemas.ts';

// Public by design: the sign-in page and its document title carry the site name
// before any credential exists, so this read cannot sit behind the admin gate
// that owns the write.
export const getSiteSettings = async (c: AuthedContext) => {
  const settings = await getRepo().siteSettings.get();
  return c.json({ site_name: settings.siteName });
};

export const getAdminSiteSettings = async (c: AuthedContext) => {
  const { siteName, codexAutoReviewFallbacks } = await getRepo().siteSettings.get();
  return c.json({ site_name: siteName, codex_auto_review_fallbacks: codexAutoReviewFallbacks });
};

export const getAutoReviewPreview = async (c: AuthedContext) => {
  const { models } = await loadCodexCatalog(userFromContext(c), undefined, effectiveUpstreamIdsFromContext(c));
  return c.json({ slugs: models.map(model => model.slug) });
};

export const putSiteSettings = async (c: CtxWithJson<typeof siteSettingsBody>) => {
  const { site_name } = c.req.valid('json');
  await getRepo().siteSettings.save({ siteName: site_name });
  return c.json({ site_name });
};

export const putAdminSiteSettings = async (c: CtxWithJson<typeof adminSiteSettingsBody>) => {
  const { site_name, codex_auto_review_fallbacks } = c.req.valid('json');
  await getRepo().siteSettings.save({
    ...(site_name !== undefined && { siteName: site_name }),
    ...(codex_auto_review_fallbacks !== undefined && { codexAutoReviewFallbacks: codex_auto_review_fallbacks }),
  });
  return await getAdminSiteSettings(c);
};
