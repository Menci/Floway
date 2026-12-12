import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

// The dashboard's own i18n instance, initialized once for the whole run so
// that a suite querying by accessible name resolves the same strings the app
// renders.
import '../src/i18n';

installDomTestEnvironment();
