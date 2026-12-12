import { createInMemoryImageProcessor } from '@floway-dev/test-utils';
import type { UpstreamServices } from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

export const stubCopilotServices = (
  overrides: Partial<UpstreamServices> = {},
): UpstreamServices => ({
  ...stubUpstreamServices(overrides),
  imageProcessor: overrides.imageProcessor ?? createInMemoryImageProcessor(),
});
