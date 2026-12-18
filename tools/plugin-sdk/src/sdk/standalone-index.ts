import { join } from 'node:path';

import { loadHostCompatJson, setDefaultHostCompatLoader } from './host-compat-default.ts';
import { resolveSdkPackageRoot } from './sdk-root.ts';

// Load `host-compat.json` lazily on first build/check so the ~98 KB ABI table
// lives once in the packaged tarball rather than inside the bundled JS chunks.
setDefaultHostCompatLoader(() => loadHostCompatJson(join(resolveSdkPackageRoot(), 'host-compat.json')));

export * from './exports.ts';
