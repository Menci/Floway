export const MAX_ANCESTOR_DELETE_DEPTH = 1000;

export const EFFECTIVE_RESPONSES_RETENTION_SQL = `COALESCE(
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)),
  (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
   FROM client_settings WHERE scope = 'global' AND scope_id = 'global'),
  0
)`;

export const requireChanges = (
  result: { readonly meta: { readonly changes?: number } } | undefined,
  label: string,
): number => {
  if (result?.meta.changes === undefined) throw new Error(`SQLite driver omitted meta.changes for ${label}`);
  return result.meta.changes;
};
