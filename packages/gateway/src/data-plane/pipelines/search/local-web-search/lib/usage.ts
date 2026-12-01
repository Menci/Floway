import type { Repo, WebSearchUsageAction } from '../../../../../repo/types.ts';
import { currentHour } from '../../../common/lib/usage.ts';
import type { WebSearchBackendName } from '../../../common/lib/web-search-types.ts';

export const recordWebSearchUsage = async (
  repo: Pick<Repo, 'webSearchUsage'>,
  args: {
    readonly backend: WebSearchBackendName;
    readonly keyId: string;
    readonly action: WebSearchUsageAction;
    readonly requests?: number;
  },
): Promise<void> => {
  await repo.webSearchUsage.record({
    backend: args.backend,
    keyId: args.keyId,
    action: args.action,
    hour: currentHour(),
    requests: args.requests ?? 1,
  });
};
