import { BUILTIN_UPSTREAM_REGISTRATIONS, disabledReasoningReaders } from './upstreams/index.ts';
import { createControlPlaneApp } from '@floway-dev/gateway-control-plane';
import { mountDataPlane } from '@floway-dev/gateway-data-plane';
import { controlPlaneAuthMiddleware } from '@floway-dev/gateway-runtime';

// Builds the control-plane Hono instance bound to the built-in upstream
// registrations so its inferred return type exposes every generic and vendor
// route to Hono RPC clients without pulling the data plane into frontend type
// checks.
const createBuiltinControlPlaneApp = () =>
  createControlPlaneApp(BUILTIN_UPSTREAM_REGISTRATIONS);

export type ControlPlaneAppType = ReturnType<typeof createBuiltinControlPlaneApp>;

// The data plane is mounted imperatively after the control-plane chain because
// the dashboard reaches /v1/chat/completions etc. by plain fetch rather than
// through the Hono RPC client.
export const createApp = () => {
  const honoApp = createBuiltinControlPlaneApp();
  mountDataPlane(honoApp, disabledReasoningReaders);
  // Require credentials before reporting 404 on unmatched paths so
  // unauthenticated probes cannot enumerate routes.
  honoApp.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return honoApp;
};
