import { createInMemoryImageProcessor, stubUpstreamServices } from '@floway-dev/test-utils';
import type { UpstreamServices } from '@floway-dev/upstream';

export const stubCopilotServices = (
  overrides: Partial<UpstreamServices> = {},
): UpstreamServices => ({
  ...stubUpstreamServices(overrides),
  imageProcessor: overrides.imageProcessor ?? createInMemoryImageProcessor(),
});
