import { createControlPlaneApp, type ControlPlaneAppType } from '@floway-dev/gateway-control-plane';
import { mountDataPlane } from '@floway-dev/gateway-data-plane';
import './upstreams/registry.ts';

// The data plane is mounted imperatively after the control-plane chain because
// the dashboard reaches /v1/chat/completions etc. by plain fetch rather than
// through the Hono RPC client.
export const createApp = () => {
  const honoApp = createControlPlaneApp();
  mountDataPlane(honoApp);
  return honoApp;
};

export type AppType = ControlPlaneAppType;
