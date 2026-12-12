import { installDomTestEnvironment } from '@floway-dev/web-lib/testing';

// The dashboard's own i18n instance and upstream web registry, initialized once
// for the whole run so suites resolve the same strings and vendor plugins the
// app renders.
import '../src/i18n';
import '../src/upstreams';

installDomTestEnvironment();
