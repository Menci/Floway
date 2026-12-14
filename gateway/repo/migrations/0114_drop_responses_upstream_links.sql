-- Remove direct downstream-to-upstream OpenAI Responses links and the
-- auxiliary response-id index added in 0113; stateful continuations always
-- expand lightweight LazyText skeletons and chain through
-- `upstream_responses_state` prefix hashes.
DROP INDEX IF EXISTS idx_upstream_responses_state_response;
DROP TABLE IF EXISTS responses_upstream_links;
