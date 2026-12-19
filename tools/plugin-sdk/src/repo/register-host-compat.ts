import { setDefaultHostCompatLoader } from '../sdk/host-compat-default.ts';
import { HOST_COMPAT_TABLE } from '@floway-dev/gateway-plugins-shared';

setDefaultHostCompatLoader(() => HOST_COMPAT_TABLE);
