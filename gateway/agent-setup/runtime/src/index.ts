// Public surface of @floway-dev/gateway-agent-setup. A host application wires the two
// route factories to its persistence and auth; everything else here supports
// implementing the repository contract.

export {
  createAgentSetupControlRoutes,
  createAgentSetupPublicRoutes,
} from './routes.ts';
export {
  type AgentSetupMutation,
  type AgentSetupRecord,
  type AgentSetupRenewal,
  type AgentSetupRepository,
  AgentSetupTokenCollisionError,
} from '@floway-dev/gateway-agent-setup-shared';
