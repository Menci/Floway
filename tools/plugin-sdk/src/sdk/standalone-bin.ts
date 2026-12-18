import { runSdkCli } from './standalone-index.ts';

process.exitCode = await runSdkCli(process.argv.slice(2));
