import { createCloudflareWorker } from './src/worker.ts';

// Re-exported here because the current binding and the rename migration's
// target resolve the class by its Worker-module export name.
export { ExecutionDO } from './src/execution-do.ts';

const worker = createCloudflareWorker();

export default {
  fetch: worker.fetch,
  scheduled: worker.scheduled,
};
