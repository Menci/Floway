import type { WebSearchUsageAction } from '../../../../../repo/types.ts';
import { currentHour } from '../../../common/lib/usage-normalization.ts';
import type { WebSearchBackendName } from '../../../common/lib/web-search-types.ts';
import type { GatewayRepo } from '../../../common/services.ts';

export const recordWebSearchUsage = async (
  repo: Pick<GatewayRepo, 'webSearchUsage'>,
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
