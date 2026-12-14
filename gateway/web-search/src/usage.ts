import type { WebSearchBackendName } from './types.ts';
import { currentHour } from '@floway-dev/gateway-contracts';
import type { WebSearchUsageAction } from '@floway-dev/gateway-contracts';
import { getRepo } from '@floway-dev/gateway-repo';
import type { Repo } from '@floway-dev/gateway-repo';

// Records a single usage row. Hour is computed at write time; `requests`
// defaults to 1. Throws if the repo write fails — callers wrap this in
// try/catch to swallow usage recording failures without masking the underlying
// backend result.
export const recordWebSearchUsage = (args: {
  backend: WebSearchBackendName;
  keyId: string;
  action: WebSearchUsageAction;
  requests?: number;
  repo?: Repo;
}): Promise<void> => (args.repo ?? getRepo()).webSearchUsage.record({
  backend: args.backend,
  keyId: args.keyId,
  action: args.action,
  hour: currentHour(),
  requests: args.requests ?? 1,
});
