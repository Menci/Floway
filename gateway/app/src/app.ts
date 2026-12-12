import { createControlPlaneApp } from '@floway-dev/gateway-control-plane';
import { mountDataPlane } from '@floway-dev/gateway-data-plane';
import { controlPlaneAuthMiddleware } from '@floway-dev/gateway-runtime';
import './upstreams/registry.ts';

// The data plane is mounted imperatively after the control-plane chain because
// the dashboard reaches /v1/chat/completions etc. by plain fetch rather than
// through the Hono RPC client.
export const createApp = () => {
  const honoApp = createControlPlaneApp();
  mountDataPlane(honoApp);
  // Require credentials before reporting 404 on unmatched paths so
  // unauthenticated probes cannot enumerate routes.
  honoApp.all('*', controlPlaneAuthMiddleware, c => c.notFound());
  return honoApp;
};
