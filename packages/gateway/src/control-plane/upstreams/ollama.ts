// Ollama Cloud usage action under the record-body contract. The data plane
// refreshes the same usage/balance pair behind a one-minute debounce; this is
// the operator's unconditional read, so it probes on every press.
//
// The config travels in the request body rather than being read back from the
// row: the edit form holds the plaintext API key, which lets an operator verify
// a key before saving it. A draft with no row yet is probed and reported
// without being persisted.

import { resolveControlPlaneFetcher } from './proxy-resolution.ts';
import { upstreamErrorMessage as errorMessage } from './shared.ts';
import { fullUpstreamActionError } from '../../access-control/upstream-edit.ts';
import { userFromContext } from '../../middleware/auth.ts';
import type { CtxWithJson } from '../../middleware/zod-validator.ts';
import { createUpstreamRuntimeRepo, getRepo } from '../../repo/index.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import type { ollamaUsageBody } from '../schemas.ts';
import type { Fetcher } from '@floway-dev/upstream';
import {
  fetchOllamaAccount,
  isOllamaUsageEnabled,
  parseOllamaUpstreamConfig,
  refreshOllamaAccount,
  refreshOllamaUsageProbe,
  type OllamaUpstreamConfig,
} from '@floway-dev/upstream-ollama';

export const ollamaUsage = async (c: CtxWithJson<typeof ollamaUsageBody>) => {
  const { record } = c.req.valid('json');
  const accessError = await fullUpstreamActionError(userFromContext(c), record.id);
  if (accessError) return c.json({ error: accessError.error }, accessError.status);
  if (record.kind !== 'ollama') return c.json({ error: 'Upstream is not an Ollama upstream' }, 400);

  let config: OllamaUpstreamConfig;
  let fetcher: Fetcher;
  try {
    config = parseOllamaUpstreamConfig(record.config);
    fetcher = await resolveControlPlaneFetcher({
      override: record.proxy_fallback_list,
      upstreamId: record.id || undefined,
      runtimeLocation: getRuntimeLocation(c.req.raw),
    });
  } catch (err) {
    return c.json({ error: errorMessage(err) }, 400);
  }
  if (!isOllamaUsageEnabled(config)) {
    return c.json({ error: 'This upstream does not have Ollama Cloud usage enabled with an API key' }, 400);
  }

  const runtimeRepo = createUpstreamRuntimeRepo(getRepo());
  // Usage and balance are what the operator pressed for, so their failure is the
  // request's. The account is read alongside them — its own background cadence
  // is a day, which is too long to wait for after fixing a key — and a failure
  // there costs the card a name rather than the reading.
  const account = (record.id === ''
    ? fetchOllamaAccount(config, fetcher)
    : refreshOllamaAccount(record.id, config, fetcher, runtimeRepo)
  ).catch((): null => null);

  try {
    const observation = await refreshOllamaUsageProbe(record.id, config, fetcher, runtimeRepo);
    return c.json({ observation, account: await account });
  } catch (err) {
    return c.json({ error: errorMessage(err) }, 502);
  }
};
