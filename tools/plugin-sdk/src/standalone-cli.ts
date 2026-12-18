import { checkPluginArchiveCore } from './checker-core.ts';
import { runCliCore } from './cli-core.ts';

process.exitCode = await runCliCore(process.argv.slice(2), {
  checkArchive: checkPluginArchiveCore,
});
