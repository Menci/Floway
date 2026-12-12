import { azureUpstreamRegistration } from './registration.ts';
import { upstreamRegistry } from '@floway-dev/upstream';

upstreamRegistry.register(azureUpstreamRegistration);

export {
  assertAzureUpstreamRecord,
  validateAzureManualModels,
  type AzureUpstreamConfig,
} from './config.ts';
