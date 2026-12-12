import { customUpstreamRegistration } from './registration.ts';
import { upstreamRegistry } from '@floway-dev/upstream';

upstreamRegistry.register(customUpstreamRegistration);

export {
  assertCustomUpstreamRecord,
  validateCustomManualModels,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
} from './config.ts';
export { CUSTOM_OPENAI_RESPONSES_RETENTION_MAX_SECONDS } from '@floway-dev/upstream-custom-shared';
