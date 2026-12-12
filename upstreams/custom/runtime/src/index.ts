import { customUpstreamRegistration } from './registration.ts';
import { upstreamRegistry } from '@floway-dev/upstream';

upstreamRegistry.register(customUpstreamRegistration);

export {
  assertCustomUpstreamRecord,
  validateCustomManualModels,
  type CustomModelsFetch,
  type CustomUpstreamConfig,
} from './config.ts';
