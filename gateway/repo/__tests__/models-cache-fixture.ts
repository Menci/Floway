import type { UpstreamRepo } from '../src/types.ts';
import type { UpstreamModel } from '@floway-dev/upstream-shared';

export const seedModelsCache = async (
  repo: UpstreamRepo,
  id: string,
  input: {
    readonly version: number;
    readonly revision: number;
    readonly fetchedAt: number;
    readonly models: readonly UpstreamModel[];
  },
): Promise<boolean> => {
  const committedVersion = await repo.publishModelsRefresh({
    id,
    version: input.version,
    revision: input.revision,
    fetchedAt: input.fetchedAt,
    models: input.models.map(model => ({ source: 'auto', model })),
  });
  return committedVersion !== null;
};
